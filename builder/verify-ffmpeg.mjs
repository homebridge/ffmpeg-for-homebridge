/* Copyright(C) 2026-2027, The Homebridge Team. All rights reserved.
 *
 * verify-ffmpeg.mjs: Check that an FFmpeg binary is the one this package promises.
 *
 * A binary passes when it is built for the target we say it is, needs nothing beyond the operating system it runs on, has every capability the capabilities file
 * beside this script lists for that target, and can run the commands a HomeKit camera plugin gives it. We read the executable's header ourselves rather than asking
 * otool, readelf or objdump...that keeps the script the same on every platform, and lets it inspect a binary built for another one.
 *
 * The check needs the network, because one command reads an address over https.
 *
 * A machine that can't run a binary can still judge its file. With --file-only we check what the header says, which is the target the binary is built for and whether it
 * is self-contained, and never start it. That needs no network. It is no proof that the binary works, and the whole check belongs on a machine of the binary's own kind.
 *
 * Usage: node builder/verify-ffmpeg.mjs --binary <path> --target <target> [--ffmpeg-version <version>] [--dump <file>]
 *        node builder/verify-ffmpeg.mjs --binary <path> --target <target> --file-only
 *
 * Every check prints a line that opens with PASS or FAIL. A line that opens with SKIP says what was not checked, and why. With --file-only that is the last line. In the
 * whole check it is the line of a command that needs an option our builds add to FFmpeg, when the binary is an FFmpeg earlier than the first that we build with that
 * option. The exit code is 0 when every check that ran passed, 1 when any failed, and 2 when the command line makes no sense.
 */
import { join, resolve } from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { parseArgs, promisify } from "node:util";
import { createSocket } from "node:dgram";
import { setTimeout as delay } from "node:timers/promises";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";

/**
 * What a check found.
 *
 * @typedef {Object} Outcome
 * @property {string[]} [detail] - Further lines to print under the message: the end of FFmpeg's error output, when it left any.
 * @property {string} message - A complete sentence naming the check and what it found.
 * @property {boolean|null} passed - Whether the binary passed, or null when the message says what was not checked.
 */

/**
 * What an executable's header says about it.
 *
 * @typedef {Object} Header
 * @property {string|null} format - The executable format, or null when the file is not one we recognize.
 * @property {string} found - What the file is, worded to follow "found" in a sentence.
 * @property {string|null} interpreter - The program interpreter an ELF file asks for, or null when it asks for none.
 * @property {string[]} libraries - The libraries a Mach-O or PE file names. We read none from an ELF file.
 * @property {string|null} machine - The processor the file is built for, or null when the file is not one we recognize.
 * @property {string|null} minimumMacOS - The oldest macOS a Mach-O file says it runs on, or null when it doesn't say.
 */

/* The targets we build for. Each one names the operating system whose rules its binary follows, and the executable format and processor its header must show. A macOS
 * target also names the oldest macOS we serve. That version is also stated in build-ffmpeg, in install.js as a Darwin kernel version, in the build workflow as the
 * machine that checks the finished binary, and in the README...they all describe the same release and change together.
 */
const TARGETS = Object.freeze({

  "darwin-arm64": { format: "Mach-O", machine: "arm64", minimumMacOS: "26.0", os: "darwin" },
  "linux-aarch64": { format: "ELF", machine: "AArch64", os: "linux" },
  "linux-x86_64": { format: "ELF", machine: "x86-64", os: "linux" },
  "windows-x86_64": { format: "PE32+", machine: "x86-64", os: "windows" }
});

const USAGE = "Usage: node builder/verify-ffmpeg.mjs --binary <path> --target <target> [--ffmpeg-version <version>] [--dump <file>]\n" +
  "       node builder/verify-ffmpeg.mjs --binary <path> --target <target> --file-only\n" +
  "Targets: " + Object.keys(TARGETS).join(", ") + ".";

// Exit codes. A usage error has its own, because it says nothing about the binary.
const EXIT_PASSED = 0;
const EXIT_FAILED = 1;
const EXIT_USAGE = 2;

// Where macOS keeps the libraries that are part of the system.
const MACOS_SYSTEM_PATHS = Object.freeze([ "/System/Library/", "/usr/lib/" ]);

/* The libraries that Windows provides, which are all that a binary may ask for there. A name belongs here because it is part of Windows, whether or not every binary we
 * check asks for it. A compiler's own library never belongs here...Windows does not bring it, and a binary that asks for one starts only where somebody has put it.
 * Windows ignores case in a library's name, and we compare in lowercase.
 */
const WINDOWS_SYSTEM_LIBRARIES = new Set([

  "advapi32.dll", "avicap32.dll", "crypt32.dll", "d2d1.dll", "dwrite.dll", "gdi32.dll", "kernel32.dll", "msvcrt.dll", "ncrypt.dll", "ole32.dll", "oleaut32.dll",
  "secur32.dll", "shell32.dll", "shlwapi.dll", "user32.dll", "ws2_32.dll", "wsock32.dll"
]);

// The C library of Windows 10 and later is split over many files, and a program names those it needs. This is how each of their names opens.
const WINDOWS_C_LIBRARY_PREFIX = "api-ms-win-crt-";

/* What makes a binary self-contained on each operating system. We link our Linux binaries fully statically. macOS and Windows expect every program to use the system's
 * own libraries, and a binary may need those there and nothing else. Each rule picks out whatever a binary needs and must not, and words what a good one shows.
 */
const STATIC_RULES = Object.freeze({

  darwin: {

    found: ({ libraries }) => describeLibraries(libraries, "macOS"),
    refused: ({ libraries }) => libraries.filter((name) => !MACOS_SYSTEM_PATHS.some((path) => name.startsWith(path)))
  },

  linux: {

    found: () => "no program interpreter, which is what makes a Linux binary static",
    refused: ({ interpreter }) => (interpreter === null) ? [] : [interpreter]
  },

  windows: {

    found: ({ libraries }) => describeLibraries(libraries, "Windows"),
    refused: ({ libraries }) => libraries.filter((name) => !isWindowsLibrary(name.toLowerCase()))
  }
});

// Where the ELF fields we read sit, as the format defines them: those of the file header, then those of each entry in the program header table it points to.
const ELF_HEADER = Object.freeze({ byteOrder: 5, class: 4, entryCount: 56, entrySize: 54, machine: 18, table: 32 });
const ELF_ENTRY = Object.freeze({ length: 32, offset: 8, type: 0 });

const ELF_CLASS_64_BIT = 2;
const ELF_ENTRY_INTERPRETER = 3;
const ELF_LITTLE_ENDIAN = 1;
const ELF_MACHINES = new Map([ [ 0x3e, "x86-64" ], [ 0xb7, "AArch64" ] ]);

// Where the Mach-O fields we read sit: those of the file header, then those of a load command. The load commands follow the header, one after another.
const MACHO_HEADER = Object.freeze({ commandCount: 16, commands: 32, machine: 4 });
const MACHO_COMMAND = Object.freeze({ libraryName: 8, minimumVersion: 12, platform: 8, size: 4, type: 0 });

// Every load command opens with its type and its size, and one that claims to be shorter than that is damaged.
const MACHO_COMMAND_MINIMUM_SIZE = 8;

// The load commands that name a library: normal, lazy, weak, re-exported and upward.
const MACHO_LIBRARY_COMMANDS = new Set([ 0xc, 0x20, 0x80000018, 0x8000001f, 0x80000023 ]);

const MACHO_BUILD_VERSION_COMMAND = 0x32;
const MACHO_MACHINES = new Map([ [ 0x1000007, "x86_64" ], [ 0x100000c, "arm64" ] ]);
const MACHO_PLATFORM_MACOS = 1;

/* Where the PE fields we read sit. The file opens with a DOS header that says where the PE signature is, and the file header follows that signature...its offsets count
 * from the signature. The optional header comes next, with its own offsets, and then the table that says where each section of the file is loaded in memory.
 */
const PE_SIGNATURE_POINTER = 0x3c;
const PE_SIGNATURE = Buffer.from("PE\0\0", "latin1");
const PE_HEADER = Object.freeze({ machine: 4, optionalHeader: 24, optionalHeaderSize: 20, sectionCount: 6 });
const PE_OPTIONAL_HEADER = Object.freeze({ directories: 112, directoryCount: 108, magic: 0 });
const PE_SECTION = Object.freeze({ address: 12, entrySize: 40, offset: 20, size: 16 });

const PE_DIRECTORY_SIZE = 8;
const PE_MACHINES = new Map([[ 0x8664, "x86-64" ]]);
const PE_MAGIC_32_BIT = 0x10b;
const PE_MAGIC_64_BIT = 0x20b;

// The directories that name libraries: those loaded when the program starts, and those loaded when it first calls them. Each is a table that ends with an empty entry.
const PE_LIBRARY_DIRECTORIES = Object.freeze([ { entrySize: 20, index: 1, name: 12 }, { entrySize: 32, index: 13, name: 4 } ]);

/* The executable formats we know, by the bytes each one opens with. The reader for a file we recognize but can never accept says only what the file is, because "a
 * universal Mach-O file" tells whoever built it far more than "unrecognized" does.
 */
const FORMATS = Object.freeze([

  { magic: Buffer.from([ 0x7f, 0x45, 0x4c, 0x46 ]), name: "ELF", read: readElf },
  { magic: Buffer.from([ 0xcf, 0xfa, 0xed, 0xfe ]), name: "Mach-O", read: readMachO },
  { magic: Buffer.from([ 0xce, 0xfa, 0xed, 0xfe ]), name: "Mach-O", read: () => unrecognized("a 32-bit Mach-O file") },
  { magic: Buffer.from([ 0xca, 0xfe, 0xba, 0xbe ]), name: "Mach-O", read: () => unrecognized("a universal Mach-O file") },
  { magic: Buffer.from([ 0xca, 0xfe, 0xba, 0xbf ]), name: "Mach-O", read: () => unrecognized("a universal Mach-O file") },
  { magic: Buffer.from("MZ", "latin1"), name: "Windows", read: readPe }
]);

// Every kind of capability, with the option that has FFmpeg list it and the function that finds the names in what FFmpeg prints.
const CAPABILITY_LISTS = Object.freeze({

  "bsf": { names: bannerNames, option: "-bsfs" },
  "decoder": { names: codecNames, option: "-decoders" },
  "demuxer": { names: formatNames, option: "-demuxers" },
  "encoder": { names: codecNames, option: "-encoders" },
  "filter": { names: filterNames, option: "-filters" },
  "hwaccel": { names: bannerNames, option: "-hwaccels" },
  "input-protocol": { names: (lines) => protocolNames(lines, "Input:"), option: "-protocols" },
  "muxer": { names: formatNames, option: "-muxers" },
  "output-protocol": { names: (lines) => protocolNames(lines, "Output:"), option: "-protocols" }
});

/* The kind for a pixel format that an encoder takes, named <encoder>:<format>. No option of FFmpeg's lists these. It gives them for one encoder at a time, in that
 * encoder's help.
 *
 * We ask about every encoder whose name opens with "lib", which is how FFmpeg names an encoder when a codec library built into the binary does the encoding. What such an
 * encoder takes depends on how that library was built...x265 takes a bit depth only when it was compiled for it. A line of this kind is what FFmpeg lists, and no proof
 * that an encode in that format works.
 */
const PIXEL_FORMAT_KIND = "pixel-format";

// Every kind that a line of the capabilities file can name.
const CAPABILITY_KINDS = new Set([ ...Object.keys(CAPABILITY_LISTS), PIXEL_FORMAT_KIND ]);

// The capabilities every binary must have, which lives beside this script.
const CAPABILITIES_FILE = new URL("capabilities", import.meta.url);

// How long FFmpeg may run and how much it may print before we stop it. Each is many times what any of our commands needs, and only a run that has gone wrong meets it.
const FFMPEG_TIMEOUT_SECONDS = 120;
const FFMPEG_OUTPUT_LIMIT_MIB = 16;

// How many lines of FFmpeg's error output we show for a failure. FFmpeg says what went wrong at the end.
const ERROR_OUTPUT_LINES = 20;

// How long we wait for packets still on their way to us once FFmpeg has finished, and how often we look.
const PACKET_WAIT_MS = 1000;
const PACKET_POLL_MS = 20;

/* The arguments our commands are made of. They are the ones Homebridge camera plugins give FFmpeg for the same jobs, in the same order, with generated video and audio
 * standing in for a camera. An option that our builds add to FFmpeg is among them too, as a plugin that uses it would give it. FFmpeg refuses an option when nothing in
 * the build declares it, which means that running these proves more than that the encoders exist.
 */
const COMMON_ARGS = Object.freeze([ "-hide_banner", "-nostats" ]);

const GENERATED_AUDIO_ARGS = Object.freeze([ "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000" ]);

const GENERATED_INPUT_ARGS = Object.freeze([ "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30", ...GENERATED_AUDIO_ARGS ]);

const FRAME_TIMING_ARGS = Object.freeze([ "-fps_mode", "passthrough", "-enc_time_base:v", "filter" ]);

const H264_ARGS = Object.freeze([

  "-codec:v", "libx264", "-preset", "veryfast", "-profile:v", "high", "-level:v", "4.0", "-pix_fmt", "yuv420p", "-noautoscale", "-bf", "0",
  "-filter:v", "scale=w=min(iw\\,1280):h=min(ih\\,720):force_original_aspect_ratio=decrease:force_divisible_by=2:in_range=auto:out_range=auto",
  "-g:v", "120", "-bufsize", "4000k", "-maxrate", "2000k", "-b:v", "2000k", ...FRAME_TIMING_ARGS
]);

const HEVC_ARGS = Object.freeze([

  "-codec:v", "libx265", "-preset", "superfast", "-profile:v", "main", "-pix_fmt", "yuv420p", "-bf", "0", "-noautoscale", "-g:v", "120", "-keyint_min", "120",
  "-x265-params", "log-level=error:open-gop=0:scenecut=0:fps=30", "-b:v", "2000k", "-maxrate", "2000k", "-bufsize", "4000k", "-tag:v", "hvc1", ...FRAME_TIMING_ARGS
]);

const FRAGMENTED_MP4_ARGS = Object.freeze([

  "-movflags", "default_base_moof+empty_moov+frag_keyframe+skip_sidx+skip_trailer", "-flush_packets", "1", "-reset_timestamps", "1", "-metadata", "comment=verify-ffmpeg"
]);

const FDK_AAC_ARGS = Object.freeze([ "-codec:a", "libfdk_aac", "-afterburner", "1" ]);

// Opus, up to the rate it is coded at.
const OPUS_FRAME_MS = 20;
const OPUS_ARGS = Object.freeze([ "-codec:a", "libopus", "-application", "lowdelay", "-frame_duration", String(OPUS_FRAME_MS), "-b:a", "32k", "-ac", "1" ]);

// What a plugin runs at startup to learn whether a kind of hardware acceleration works. The plugin names that kind with -hwaccel, which we leave out...a machine without
// the hardware fails that by design.
const HARDWARE_PROBE_ARGS = Object.freeze([

  "-hide_banner", "-v", "quiet", "-t", "1", "-f", "lavfi", "-i", "color=black:1920x1080", "-c:v", "libx264", "-f", "null", "-"
]);

// A HomeKit Secure Video recording: H.264 with low-delay AAC, as fragmented MP4.
const RECORDING_ARGS = Object.freeze([

  ...COMMON_ARGS, ...GENERATED_INPUT_ARGS, "-t", "2", "-map", "0:v:0", ...H264_ARGS, ...FRAGMENTED_MP4_ARGS,
  "-map", "1:a:0", ...FDK_AAC_ARGS, "-profile:a", "38", "-ar", "16k", "-ac", "1", "-f", "mp4", "pipe:1"
]);

// The same for HEVC with Opus.
const HEVC_OPUS_ARGS = Object.freeze([

  ...COMMON_ARGS, ...GENERATED_INPUT_ARGS, "-t", "2", "-map", "0:v:0", ...HEVC_ARGS, ...FRAGMENTED_MP4_ARGS,
  "-map", "1:a:0", ...OPUS_ARGS, "-ar", "48000", "-f", "mp4", "pipe:1"
]);

// The frames a decode writes. They are small, because all we do with them is count them. In this pixel format, a pixel takes 12 bits.
const DECODED_FRAME = Object.freeze({ bitsPerPixel: 12, height: 90, pixelFormat: "yuv420p", width: 160 });
const DECODED_FRAME_BYTES = (DECODED_FRAME.width * DECODED_FRAME.height * DECODED_FRAME.bitsPerPixel) / 8;

/* A read over https. The address is that of a file this project has published, which never moves, on the host that install.js downloads from.
 *
 * We read the file as raw audio, a format that takes any bytes at all. That leaves FFmpeg nothing to refuse in the file itself, and its exit code speaks for the
 * connection. Where FFmpeg checks certificates, as it does by default from version 9.0, it speaks for the certificate too...a binary that looks for certificates where
 * the machine keeps none fails here. The time limit ends the read after the first bytes, and a connection that drops is tried again, as install.js tries a download
 * again.
 */
const HTTPS_ADDRESS = "https://github.com/homebridge/ffmpeg-for-homebridge/releases/download/v2.2.3/ffmpeg-alpine-x86_64.tar.gz";

const HTTPS_READ_ARGS = Object.freeze([

  ...COMMON_ARGS, "-f", "s16le", "-ar", "48000", "-ac", "1", "-t", "0.01", "-reconnect_on_network_error", "1", "-reconnect_on_http_error", "429,5xx",
  "-reconnect_max_retries", "3", "-reconnect_delay_max", "5", "-i", HTTPS_ADDRESS, "-f", "s16le", "pipe:1"
]);

// A live view, up to the sinks its packets go to.
const LIVE_VIEW_ARGS = Object.freeze([

  ...COMMON_ARGS, ...GENERATED_INPUT_ARGS, "-t", "2", "-map", "0:v:0", ...H264_ARGS,
  "-map", "1:a:0", ...FDK_AAC_ARGS, "-flags:a", "+global_header", "-profile:a", "38", "-ar", "16k", "-b:a", "24k", "-ac", "1", "-f", "tee"
]);

// The streams of a live view, each with the RTP payload type HomeKit usually asks for. A plugin lets a view go on without its audio, never without its video.
const LIVE_VIEW_STREAMS = Object.freeze([

  { name: "video", options: "select=v", packetSize: 1200, payloadType: 99, ssrc: 1 },
  { name: "audio", options: "select=a:onfail=ignore", packetSize: 384, payloadType: 110, ssrc: 2 }
]);

/* The RTP clock of an Opus stream. HomeKit expects it to count at the sample rate that it asked for, and FFmpeg counts it at 48000 whatever the audio is coded at, as
 * RFC 7587 says. Our builds add the option opus_clock_rate to FFmpeg's RTP output to set that rate. We code audio at a rate HomeKit asks for, set the clock to the same
 * one, and read from the packets how far the clock moves for each frame of audio.
 */
const OPUS_CLOCK_RATE = 16000;
const OPUS_CLOCK_STEP = (OPUS_CLOCK_RATE * OPUS_FRAME_MS) / 1000;

// The first FFmpeg that we build with that option. A binary of an earlier one does not have it, and that is no fault in the binary.
const OPUS_CLOCK_FIRST_VERSION = "9.1";

// Audio alone, up to the sink its packets go to.
const OPUS_CLOCK_ARGS = Object.freeze([

  ...COMMON_ARGS, ...GENERATED_AUDIO_ARGS, "-t", "2", "-map", "0:a:0", ...OPUS_ARGS, "-ar", String(OPUS_CLOCK_RATE), "-f", "tee"
]);

const OPUS_CLOCK_STREAMS = Object.freeze([{ name: "audio", options: "select=a:opus_clock_rate=" + OPUS_CLOCK_RATE, packetSize: 384, payloadType: 110, ssrc: 1 }]);

// Where the counters in an RTP packet's header sit, as the protocol defines them: a sequence number of 16 bits and a timestamp of 32. SRTP leaves both in the clear.
const RTP_HEADER = Object.freeze({ sequenceNumber: 2, timestamp: 4 });

// The SRTP suite we encrypt with, and the length it fixes for the key and salt FFmpeg takes as one value: 16 bytes of key and 14 of salt.
const SRTP_KEY_AND_SALT_LENGTH = 30;
const SRTP_SUITE = "AES_CM_128_HMAC_SHA1_80";

const LOOPBACK_ADDRESS = "127.0.0.1";

const execFileAsync = promisify(execFile);

// A command line we can't act on.
class UsageError extends Error {

  name = "UsageError";
}

/**
 * Splits text into lines, whichever line ending it uses. FFmpeg ends its lines with CRLF on Windows, and git can check our own files out that way there.
 *
 * @param {string} text - The text to split.
 * @returns {string[]} The lines, without their endings.
 */
function textLines(text) {

  return text.split(/\r?\n/);
}

/**
 * Reads the command line.
 *
 * @param {string[]} args - The arguments that follow the script's name.
 * @returns {{ binary: string, dump: string|undefined, ffmpegVersion: string|undefined, fileOnly: boolean, target: string }} The options, with every path made absolute.
 * @throws {UsageError} If an option is unknown, a value is missing, the target is not one we build for, or an option asks for what --file-only can't tell.
 */
export function parseArguments(args) {

  let values;

  try {

    ({ values } = parseArgs({

      args,
      options: {

        binary: { type: "string" },
        dump: { type: "string" },
        "ffmpeg-version": { type: "string" },
        "file-only": { type: "boolean" },
        target: { type: "string" }
      }
    }));
  } catch(error) {

    throw new UsageError(error.message);
  }

  // An empty value is a missing one. A shell passes it when the variable behind it was never set, and taking an empty version as "any version" would hide that.
  const empty = Object.keys(values).find((name) => !values[name]);

  if(empty) {

    throw new UsageError("The option --" + empty + " needs a value.");
  }

  const missing = [ "binary", "target" ].find((name) => values[name] === undefined);

  if(missing) {

    throw new UsageError("The option --" + missing + " is required.");
  }

  if(!Object.hasOwn(TARGETS, values.target)) {

    throw new UsageError("There is no target named " + values.target + ".");
  }

  const fileOnly = values["file-only"] ?? false;
  const unanswerable = [ "dump", "ffmpeg-version" ].find((name) => values[name] !== undefined);

  if(fileOnly && unanswerable) {

    throw new UsageError("The option --" + unanswerable + " asks for what only a running binary can tell, and --file-only never starts it.");
  }

  return { binary: resolve(values.binary), dump: values.dump && resolve(values.dump), ffmpegVersion: values["ffmpeg-version"], fileOnly, target: values.target };
}

/**
 * Words what a recognized file is.
 *
 * @param {string} format - The executable format.
 * @param {string} machine - The processor.
 * @returns {string} The words, to follow "found" or "needs" in a sentence.
 */
function describeFile(format, machine) {

  return "a file in the " + format + " format for " + machine;
}

/**
 * Builds the header of a file we recognize.
 *
 * @param {Pick<Header, "format" | "machine"> & Partial<Header>} fields - What was read.
 * @returns {Header} The header.
 */
function recognized({ format, interpreter = null, libraries = [], machine, minimumMacOS = null }) {

  return { format, found: describeFile(format, machine), interpreter, libraries, machine, minimumMacOS };
}

/**
 * Builds the header of a file that can't be any target's binary.
 *
 * @param {string} found - What the file is, worded to follow "found" in a sentence.
 * @returns {Header} The header.
 */
function unrecognized(found) {

  return { format: null, found, interpreter: null, libraries: [], machine: null, minimumMacOS: null };
}

/**
 * Names a processor from the number an executable gives for it.
 *
 * @param {Map<number, string>} machines - The processors we know for the executable's format.
 * @param {number} value - The number in the header.
 * @returns {string} The processor's name, or the number itself for one we don't know.
 */
function machineName(machines, value) {

  return machines.get(value) ?? "machine type 0x" + value.toString(16);
}

/**
 * Reads NUL-terminated text.
 *
 * @param {Buffer} bytes - The file's bytes.
 * @param {number} start - Where the text starts.
 * @param {number} end - Where the space set aside for the text ends.
 * @returns {string} The text, without its terminator.
 * @throws {RangeError} If the text has no terminator within its space.
 */
function readText(bytes, start, end = bytes.length) {

  const terminator = bytes.indexOf(0, start);

  if((terminator === -1) || (terminator >= end)) {

    throw new RangeError("The text at " + start + " has no end.");
  }

  return bytes.toString("utf8", start, terminator);
}

/**
 * Reads an ELF header. An executable that needs the dynamic linker names it as its program interpreter, and that entry is the one we look for.
 *
 * @param {Buffer} bytes - The file's bytes.
 * @returns {Header} What the header says.
 */
function readElf(bytes) {

  if(bytes.readUInt8(ELF_HEADER.class) !== ELF_CLASS_64_BIT) {

    return unrecognized("a 32-bit ELF file");
  }

  if(bytes.readUInt8(ELF_HEADER.byteOrder) !== ELF_LITTLE_ENDIAN) {

    return unrecognized("a big-endian ELF file");
  }

  const count = bytes.readUInt16LE(ELF_HEADER.entryCount);
  const entrySize = bytes.readUInt16LE(ELF_HEADER.entrySize);
  const machine = machineName(ELF_MACHINES, bytes.readUInt16LE(ELF_HEADER.machine));
  const table = Number(bytes.readBigUInt64LE(ELF_HEADER.table));

  let interpreter = null;

  for(let index = 0; index < count; index++) {

    const entry = table + (index * entrySize);

    if(bytes.readUInt32LE(entry + ELF_ENTRY.type) === ELF_ENTRY_INTERPRETER) {

      const start = Number(bytes.readBigUInt64LE(entry + ELF_ENTRY.offset));

      interpreter = readText(bytes, start, start + Number(bytes.readBigUInt64LE(entry + ELF_ENTRY.length)));
    }
  }

  return recognized({ format: "ELF", interpreter, machine });
}

/**
 * Words the version number a Mach-O file packs into 32 bits: 16 for the major version, then 8 each for the minor version and the patch.
 *
 * @param {number} packed - The packed version.
 * @returns {string} The version, such as "15.0", with the patch only when there is one.
 */
function unpackVersion(packed) {

  const patch = packed & 0xff;

  return [ packed >>> 16, (packed >>> 8) & 0xff, ...(patch ? [patch] : []) ].join(".");
}

/**
 * Reads a thin 64-bit Mach-O header and its load commands. We take the minimum version from a build-version command for macOS alone, because the same command can
 * describe another Apple platform.
 *
 * @param {Buffer} bytes - The file's bytes.
 * @returns {Header} What the header says.
 */
function readMachO(bytes) {

  const count = bytes.readUInt32LE(MACHO_HEADER.commandCount);
  const libraries = [];
  const machine = machineName(MACHO_MACHINES, bytes.readUInt32LE(MACHO_HEADER.machine));

  let command = MACHO_HEADER.commands;
  let minimumMacOS = null;

  for(let index = 0; index < count; index++) {

    const size = bytes.readUInt32LE(command + MACHO_COMMAND.size);
    const type = bytes.readUInt32LE(command + MACHO_COMMAND.type);

    // Each command's size is what takes us to the next one. We refuse one too small to be real, because a size of zero would have us read the same command forever.
    if(size < MACHO_COMMAND_MINIMUM_SIZE) {

      throw new RangeError("The load command at " + command + " is too short.");
    }

    if(MACHO_LIBRARY_COMMANDS.has(type)) {

      libraries.push(readText(bytes, command + bytes.readUInt32LE(command + MACHO_COMMAND.libraryName), command + size));
    }

    if((type === MACHO_BUILD_VERSION_COMMAND) && (bytes.readUInt32LE(command + MACHO_COMMAND.platform) === MACHO_PLATFORM_MACOS)) {

      minimumMacOS = unpackVersion(bytes.readUInt32LE(command + MACHO_COMMAND.minimumVersion));
    }

    command += size;
  }

  return recognized({ format: "Mach-O", libraries, machine, minimumMacOS });
}

/**
 * Reads a PE32+ header and the libraries its import tables name. The tables refer to everything by its address in memory, and the section table is what says where in
 * the file each address is.
 *
 * @param {Buffer} bytes - The file's bytes.
 * @returns {Header} What the header says.
 */
function readPe(bytes) {

  const header = bytes.readUInt32LE(PE_SIGNATURE_POINTER);

  if(!bytes.subarray(header, header + PE_SIGNATURE.length).equals(PE_SIGNATURE)) {

    return unrecognized("a DOS or Windows file with no PE header");
  }

  const optionalHeader = header + PE_HEADER.optionalHeader;
  const magic = bytes.readUInt16LE(optionalHeader + PE_OPTIONAL_HEADER.magic);

  if(magic !== PE_MAGIC_64_BIT) {

    return unrecognized((magic === PE_MAGIC_32_BIT) ? "a 32-bit PE file" : "a PE file of an unknown type");
  }

  const directoryCount = bytes.readUInt32LE(optionalHeader + PE_OPTIONAL_HEADER.directoryCount);
  const libraries = [];
  const machine = machineName(PE_MACHINES, bytes.readUInt16LE(header + PE_HEADER.machine));
  const sectionTable = optionalHeader + bytes.readUInt16LE(header + PE_HEADER.optionalHeaderSize);

  const sections = Array.from({ length: bytes.readUInt16LE(header + PE_HEADER.sectionCount) }, (_, index) => {

    const section = sectionTable + (index * PE_SECTION.entrySize);

    return {

      address: bytes.readUInt32LE(section + PE_SECTION.address),
      offset: bytes.readUInt32LE(section + PE_SECTION.offset),
      size: bytes.readUInt32LE(section + PE_SECTION.size)
    };
  });

  const fileOffset = (address) => {

    const section = sections.find((candidate) => (address >= candidate.address) && (address < (candidate.address + candidate.size)));

    if(!section) {

      throw new RangeError("The address " + address + " is in no section of the file.");
    }

    return section.offset + (address - section.address);
  };

  for(const directory of PE_LIBRARY_DIRECTORIES) {

    // A file lists only as many directories as it needs, and gives the address zero to one it leaves empty.
    const address = (directory.index < directoryCount) ?
      bytes.readUInt32LE(optionalHeader + PE_OPTIONAL_HEADER.directories + (directory.index * PE_DIRECTORY_SIZE)) : 0;

    if(!address) {

      continue;
    }

    let entry = fileOffset(address);
    let name = bytes.readUInt32LE(entry + directory.name);

    while(name) {

      libraries.push(readText(bytes, fileOffset(name)));
      entry += directory.entrySize;
      name = bytes.readUInt32LE(entry + directory.name);
    }
  }

  return recognized({ format: "PE32+", libraries, machine });
}

/**
 * Reads what an executable's header says about it. A read past the end of the bytes raises a RangeError, from Buffer's own methods as from ours, and we answer that the
 * file is damaged or incomplete...a file cut short is a finding about the binary, not a fault in the check.
 *
 * @param {Buffer} bytes - The file's bytes.
 * @returns {Header} What the header says.
 */
export function readHeader(bytes) {

  const format = FORMATS.find(({ magic }) => bytes.subarray(0, magic.length).equals(magic));

  if(!format) {

    return unrecognized("a file that is not an executable of any kind we know");
  }

  try {

    return format.read(bytes);
  } catch(error) {

    if(!(error instanceof RangeError)) {

      throw error;
    }

    return unrecognized("a damaged or incomplete " + format.name + " file");
  }
}

/**
 * Says whether one dotted version number is later than another. A missing part counts as zero.
 *
 * @param {string} version - The version to judge.
 * @param {string} limit - The version to judge it against.
 * @returns {boolean} True if the version is later than the limit.
 */
function isLaterVersion(version, limit) {

  const limitParts = limit.split(".").map(Number);
  const versionParts = version.split(".").map(Number);

  for(let index = 0; index < Math.max(limitParts.length, versionParts.length); index++) {

    const difference = (versionParts[index] ?? 0) - (limitParts[index] ?? 0);

    if(difference) {

      return difference > 0;
    }
  }

  return false;
}

/**
 * Checks that a binary is built for its target: the executable format, the processor and, on macOS, the oldest release it runs on.
 *
 * @param {Header} header - What the binary's header says.
 * @param {string} target - The target the binary is meant for.
 * @returns {Outcome} What the check found.
 */
export function checkTarget(header, target) {

  const { format, machine, minimumMacOS } = TARGETS[target];
  const found = "The target check found " + header.found;

  if((header.format !== format) || (header.machine !== machine)) {

    return { message: found + ", and " + target + " needs " + describeFile(format, machine) + ".", passed: false };
  }

  if(!minimumMacOS) {

    return { message: found + ".", passed: true };
  }

  if(header.minimumMacOS === null) {

    return { message: found + " that does not say which macOS it needs.", passed: false };
  }

  return isLaterVersion(header.minimumMacOS, minimumMacOS) ?
    { message: found + " that needs macOS " + header.minimumMacOS + ", and we serve macOS " + minimumMacOS + ".", passed: false } :
    { message: found + " that runs on macOS " + header.minimumMacOS + " and later.", passed: true };
}

/**
 * Says whether Windows provides a library.
 *
 * @param {string} name - The library's name, in lowercase.
 * @returns {boolean} True if it does.
 */
function isWindowsLibrary(name) {

  return WINDOWS_SYSTEM_LIBRARIES.has(name) || name.startsWith(WINDOWS_C_LIBRARY_PREFIX);
}

/**
 * Words how many libraries a binary names, once we know that all of them are part of its operating system.
 *
 * @param {string[]} libraries - The libraries its header names.
 * @param {string} system - The operating system's name.
 * @returns {string} The words, to follow "found" in a sentence.
 */
function describeLibraries(libraries, system) {

  switch(libraries.length) {

    case 0: {

      return "no library named";
    }

    case 1: {

      return "1 library named, which is part of " + system;
    }

    default: {

      return libraries.length + " libraries named, all of them part of " + system;
    }
  }
}

/**
 * Checks that a binary is self-contained, by the rule for its target's operating system. A file in another format fails, because the rule would find nothing to refuse
 * in it and pass a binary it never judged.
 *
 * @param {Header} header - What the binary's header says.
 * @param {string} target - The target the binary is meant for.
 * @returns {Outcome} What the check found.
 */
export function checkStatic(header, target) {

  const { format, os } = TARGETS[target];

  if(header.format !== format) {

    return { message: "The static check reads files in the " + format + " format, and found " + header.found + ".", passed: false };
  }

  const refused = STATIC_RULES[os].refused(header);

  return refused.length ?
    { message: "The static check found a binary that needs what a self-contained one must not: " + refused.join(", ") + ".", passed: false } :
    { message: "The static check found " + STATIC_RULES[os].found(header) + ".", passed: true };
}

/**
 * Finds the version in what FFmpeg printed when asked for it, along with whatever suffix its build added.
 *
 * @param {string} text - What FFmpeg printed.
 * @returns {string|undefined} The version, or undefined when there is none.
 */
function readVersion(text) {

  return text.match(/^ffmpeg version (.+?) Copyright/)?.[1];
}

/**
 * Says whether a binary is an FFmpeg from before the first that we build with the option opus_clock_rate. We go by the number its version opens with, and leave the
 * rest of it alone. A version that opens with no number, or that we can't read, says nothing about its age, and we then answer no...the command that needs the option
 * runs, and shows whether the binary has it.
 *
 * We never ask the binary whether it lists the option. That would excuse one that we built without it by mistake, which is the one that has to fail.
 *
 * @param {string} text - What FFmpeg printed when asked for its version.
 * @returns {boolean} True if the binary is from before the option.
 */
export function predatesOpusClock(text) {

  const number = readVersion(text)?.match(/^\d+(?:\.\d+)*/)?.[0];

  return (number !== undefined) && isLaterVersion(OPUS_CLOCK_FIRST_VERSION, number);
}

/**
 * Checks the version a binary reports. Our builds add their own suffix after a hyphen, and a version matches with or without one.
 *
 * @param {string} text - What FFmpeg printed when asked for its version.
 * @param {string} [expected] - The FFmpeg version the binary must be. Any version passes when there is none.
 * @returns {Outcome} What the check found.
 */
export function checkVersion(text, expected) {

  const version = readVersion(text);

  if(!version) {

    return { message: "The version check found no version in what FFmpeg printed.", passed: false };
  }

  if((expected !== undefined) && (version !== expected) && !version.startsWith(expected + "-")) {

    return { message: "The version check found FFmpeg " + version + ", and expected " + expected + ".", passed: false };
  }

  return { message: "The version check found FFmpeg " + version + ".", passed: true };
}

/**
 * Finds the rows under the line of dashes that ends the legend in most of FFmpeg's lists.
 *
 * @param {string[]} lines - The lines FFmpeg printed.
 * @returns {string[]} The rows, or none when there is no such line.
 */
function rowsUnderLegend(lines) {

  const legendEnd = lines.findIndex((line) => /^ -+$/.test(line));

  return (legendEnd === -1) ? [] : lines.slice(legendEnd + 1);
}

/**
 * Finds the names in a list of encoders or decoders, whose rows hold a column of flags and then the name.
 *
 * @param {string[]} lines - The lines FFmpeg printed.
 * @returns {string[]} The names.
 */
function codecNames(lines) {

  return rowsUnderLegend(lines).flatMap((row) => row.match(/^ \S{6} (\S+)/)?.[1] ?? []);
}

/**
 * Finds the names in a list of muxers or demuxers. Each flag has a column of its own here, blank when the flag is unset, which is why we read the columns by position.
 * A format known by several names lists them all, joined by commas.
 *
 * @param {string[]} lines - The lines FFmpeg printed.
 * @returns {string[]} The names.
 */
function formatNames(lines) {

  return rowsUnderLegend(lines).flatMap((row) => row.match(/^ [D ][E ][d ] (\S+)/)?.[1].split(",") ?? []);
}

/**
 * Finds the names in a list of filters. We know a filter's row by the arrow between its inputs and its outputs rather than by where the legend ends, because not every
 * version of FFmpeg marks that.
 *
 * @param {string[]} lines - The lines FFmpeg printed.
 * @returns {string[]} The names.
 */
function filterNames(lines) {

  return lines.flatMap((line) => line.match(/^ +\S+ +(\S+) +\S*->\S* /)?.[1] ?? []);
}

/**
 * Finds the names in a list that has one a line, under a banner that ends with a colon.
 *
 * @param {string[]} lines - The lines FFmpeg printed.
 * @returns {string[]} The names.
 */
function bannerNames(lines) {

  return lines.map((line) => line.trim()).filter((line) => line && !line.endsWith(":"));
}

/**
 * Finds the names in one direction's section of the protocol list. The names are indented and the headings are not, which is what ends a section.
 *
 * @param {string[]} lines - The lines FFmpeg printed.
 * @param {string} heading - The heading of the section to read.
 * @returns {string[]} The names.
 */
function protocolNames(lines, heading) {

  const names = [];
  let wanted = false;

  for(const line of lines) {

    if(!line.startsWith(" ")) {

      wanted = line === heading;

      continue;
    }

    if(wanted) {

      names.push(line.trim());
    }
  }

  return names;
}

/**
 * Turns one of FFmpeg's lists into capability lines, each a kind and a name.
 *
 * @param {string} kind - The kind of capability the list holds.
 * @param {string} text - What FFmpeg printed.
 * @returns {string[]} The capability lines.
 */
export function parseList(kind, text) {

  return CAPABILITY_LISTS[kind].names(textLines(text)).map((name) => kind + " " + name);
}

/**
 * Turns the pixel formats in an encoder's help into capability lines. The help gives them all on one line, and leaves that line out for an encoder that takes none, as an
 * audio encoder does.
 *
 * @param {string} encoder - The encoder's name.
 * @param {string} text - What FFmpeg printed.
 * @returns {string[]} The capability lines.
 */
export function parsePixelFormats(encoder, text) {

  const formats = text.match(/^ *Supported pixel formats:(.*)$/m)?.[1].match(/\S+/g) ?? [];

  return formats.map((format) => PIXEL_FORMAT_KIND + " " + encoder + ":" + format);
}

/**
 * Reads a capabilities file: a kind and a name on each line, and then the targets that need the capability when not all of them do. Blank lines and lines that open
 * with # are skipped.
 *
 * @param {string} text - The file's text.
 * @returns {{ capability: string, targets: string[] }[]} The capabilities. One that applies to every target has no targets listed.
 * @throws {Error} If a line is malformed, or names a kind or a target we don't know, or if no line names a capability.
 */
export function parseCapabilities(text) {

  const entries = [];

  for(const [ index, line ] of textLines(text).entries()) {

    if(!line.trim() || line.startsWith("#")) {

      continue;
    }

    const [ kind, name, ...targets ] = line.trim().split(/\s+/);
    const where = "Line " + (index + 1) + " of the capabilities file, \"" + line + "\", ";

    if(!name) {

      throw new Error(where + "needs both a kind and a name.");
    }

    if(!CAPABILITY_KINDS.has(kind)) {

      throw new Error(where + "names an unknown kind, " + kind + ".");
    }

    const unknown = targets.find((target) => !Object.hasOwn(TARGETS, target));

    if(unknown) {

      throw new Error(where + "names an unknown target, " + unknown + ".");
    }

    entries.push({ capability: kind + " " + name, targets });
  }

  // No binary lacks anything on an empty list. A file emptied by mistake would turn this check off, and every binary would pass it.
  if(!entries.length) {

    throw new Error("The capabilities file names no capability.");
  }

  return entries;
}

/**
 * Picks the capabilities that apply to a target.
 *
 * @param {{ capability: string, targets: string[] }[]} entries - The capabilities file's entries.
 * @param {string} target - The target.
 * @returns {string[]} The capability lines the target's binary must have.
 */
export function requiredCapabilities(entries, target) {

  return entries.filter(({ targets }) => !targets.length || targets.includes(target)).map(({ capability }) => capability);
}

/**
 * Compares the capabilities a binary has with those it must have.
 *
 * @param {Set<string>} present - The binary's capability lines.
 * @param {string[]} required - The capability lines it must have.
 * @returns {Outcome} What the check found, naming everything missing.
 */
export function compareCapabilities(present, required) {

  const missing = required.filter((capability) => !present.has(capability));

  return missing.length ?
    { message: "The capabilities check found these missing: " + missing.join(", ") + ".", passed: false } :
    { message: "The capabilities check found all " + required.length + " that are required among the " + present.size + " this binary has.", passed: true };
}

/**
 * Writes out everything a binary can do and every library it names, in the grammar of the capabilities file. The lines are sorted, which makes two binaries' lists easy
 * to compare.
 *
 * @param {Iterable<string>} present - The binary's capability lines.
 * @param {string[]} libraries - The libraries its header names.
 * @returns {string} The text of the dump.
 */
export function formatDump(present, libraries) {

  const lines = new Set([ ...present, ...libraries.map((name) => "library " + name) ]);

  return [...lines].sort().join("\n") + "\n";
}

/**
 * Finds the top-level boxes of an MP4. A box opens with its size and its type...a size of one means the real size follows the type in 64 bits, and a size of zero means
 * the box runs to the end.
 *
 * @param {Buffer} bytes - The MP4's bytes.
 * @returns {string[]} The type of each box, in order.
 */
function boxTypes(bytes) {

  const types = [];
  let offset = 0;

  while((offset + 8) <= bytes.length) {

    let size = bytes.readUInt32BE(offset);

    types.push(bytes.toString("latin1", offset + 4, offset + 8));

    if((size === 1) && ((offset + 16) <= bytes.length)) {

      size = Number(bytes.readBigUInt64BE(offset + 8));
    }

    // Nothing follows a box that runs to the end, and nothing we can find follows one whose size can't be right.
    if(size < 8) {

      break;
    }

    offset += size;
  }

  return types;
}

/**
 * Judges the output of a command that writes fragmented MP4: a file type box first, and at least one fragment.
 *
 * @param {Buffer} output - What the command wrote.
 * @returns {{ found: string, passed: boolean }} The verdict, worded to follow "The command" when it passes and "The command failed because" when it doesn't.
 */
export function judgeFragmentedMp4(output) {

  const types = boxTypes(output);

  if(types[0] !== "ftyp") {

    return { found: "its output does not open with an ftyp box", passed: false };
  }

  if(!types.includes("moof")) {

    return { found: "its output holds no moof box", passed: false };
  }

  return { found: "wrote " + output.length + " bytes of MP4 that open with an ftyp box and hold a moof box", passed: true };
}

/**
 * Judges the output of a command that only has to write something.
 *
 * @param {Buffer} output - What the command wrote.
 * @param {string} contents - What was written, worded to follow "bytes of".
 * @returns {{ found: string, passed: boolean }} The verdict, worded as judgeFragmentedMp4 words its own.
 */
export function judgeBytes(output, contents) {

  if(!output.length) {

    return { found: "its output is empty", passed: false };
  }

  return { found: "wrote " + output.length + ((output.length === 1) ? " byte of " : " bytes of ") + contents, passed: true };
}

/**
 * Judges the output of a command that decodes video: at least one whole frame, and nothing over. We never ask for an exact number of frames, because FFmpeg can repeat or
 * drop one to keep a clip's timing.
 *
 * @param {Buffer} output - What the command wrote.
 * @returns {{ found: string, passed: boolean }} The verdict, worded as judgeFragmentedMp4 words its own.
 */
export function judgeFrames(output) {

  if(!output.length) {

    return { found: "its output is empty", passed: false };
  }

  const rest = output.length % DECODED_FRAME_BYTES;

  if(rest) {

    return { found: "its output ends at byte " + rest + " of a " + DECODED_FRAME_BYTES + "-byte frame", passed: false };
  }

  const count = output.length / DECODED_FRAME_BYTES;

  return { found: "wrote " + count + ((count === 1) ? " frame" : " frames") + " of video", passed: true };
}

/**
 * Picks out the packets of a stream's own type. The low seven bits of an RTP packet's second byte are its payload type. FFmpeg also sends RTCP reports to the same
 * port, and those bits of a report read as a type that none of our streams has.
 *
 * @param {{ datagrams: Buffer[], payloadType: number }} stream - The stream, with what arrived for it.
 * @returns {Buffer[]} The packets, in the order they arrived.
 */
function ownPackets({ datagrams, payloadType }) {

  return datagrams.filter((datagram) => (datagram[1] & 0x7f) === payloadType);
}

/**
 * Words why a stream counts as silent, when no packet of its own type arrived for it.
 *
 * @param {{ name: string, total: number }} stream - The stream, with how many packets of any type arrived for it.
 * @returns {string} The words, to follow "because" in a sentence.
 */
function describeSilence({ name, total }) {

  switch(total) {

    case 0: {

      return "no packet arrived for " + name;
    }

    case 1: {

      return "the only packet that arrived for " + name + " did not carry " + name;
    }

    default: {

      return "none of the " + total + " packets that arrived for " + name + " carried " + name;
    }
  }
}

/**
 * Judges the packets that reached us from a live view. We ask for a packet of the stream's own type because FFmpeg sends an RTCP report to the same port before any
 * media...a report alone would mean that no media ever arrived. This says that the packets were delivered, and nothing about whether they were encrypted.
 *
 * @param {{ datagrams: Buffer[], name: string, payloadType: number }[]} streams - The streams, with what arrived for each one.
 * @returns {{ found: string, passed: boolean }} The verdict, worded as judgeFragmentedMp4 words its own.
 */
export function judgeDatagrams(streams) {

  const counts = streams.map(({ datagrams, name, payloadType }) => ({ media: ownPackets({ datagrams, payloadType }).length, name, total: datagrams.length }));

  const silent = counts.filter(({ media }) => !media);

  if(silent.length) {

    return { found: silent.map(describeSilence).join(" and "), passed: false };
  }

  return { found: "sent packets that arrived: " + counts.map(({ media, name }) => media + " of " + name).join(" and "), passed: true };
}

/**
 * Judges the RTP clock of an Opus stream, by how far it moves from one packet to the next. Each packet holds one frame of audio, and the clock must move by that frame's
 * length at the rate we asked for.
 *
 * Packets can arrive in any order, and some not at all. We pair them by their sequence numbers, which leaves out a step where a packet is missing rather than reading
 * across the gap. Both the sequence number and the timestamp start anywhere and wrap.
 *
 * @param {{ datagrams: Buffer[], name: string, payloadType: number }} stream - The stream, with what arrived for it.
 * @returns {{ found: string, passed: boolean }} The verdict, worded as judgeFragmentedMp4 words its own.
 */
export function judgeOpusClock({ datagrams, name, payloadType }) {

  const packets = ownPackets({ datagrams, payloadType });

  if(!packets.length) {

    return { found: describeSilence({ name, total: datagrams.length }), passed: false };
  }

  if(packets.some((packet) => packet.length < (RTP_HEADER.timestamp + 4))) {

    return { found: "a packet of " + name + " is too short to hold a timestamp", passed: false };
  }

  const timestamps = new Map(packets.map((packet) => [ packet.readUInt16BE(RTP_HEADER.sequenceNumber), packet.readUInt32BE(RTP_HEADER.timestamp) ]));

  const steps = [...timestamps].flatMap(([ sequenceNumber, timestamp ]) => {

    const next = timestamps.get((sequenceNumber + 1) & 0xffff);

    return (next === undefined) ? [] : [(next - timestamp) >>> 0];
  });

  if(!steps.length) {

    return { found: "no packet of " + name + " arrived along with the one that follows it", passed: false };
  }

  const wrong = steps.find((step) => step !== OPUS_CLOCK_STEP);

  if(wrong !== undefined) {

    return { found: "its RTP clock moved by " + wrong + " from one packet to the next, and we expected " + OPUS_CLOCK_STEP, passed: false };
  }

  return {

    found: "sent " + name + " whose RTP clock moved by " + OPUS_CLOCK_STEP + " at " + ((steps.length === 1) ? "the 1 step" : ("each of the " + steps.length + " steps")) +
      " we read",
    passed: true
  };
}

/**
 * Words how a run of FFmpeg failed.
 *
 * @param {{ code: number|string|null, killed: boolean, signal: string|null }} error - The error Node raised for the run.
 * @returns {string} The words, to follow "because" in a sentence.
 */
function describeFailure({ code, killed, signal }) {

  // Node also stops FFmpeg when it prints too much, which is why we look for that ahead of the time limit.
  if(code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {

    return "FFmpeg wrote more than " + FFMPEG_OUTPUT_LIMIT_MIB + " MiB";
  }

  if(killed) {

    return "FFmpeg was still running after " + FFMPEG_TIMEOUT_SECONDS + " seconds";
  }

  return signal ? ("FFmpeg was ended by " + signal) : ("FFmpeg exited with code " + code);
}

/**
 * Runs FFmpeg without blocking, which is what lets the packets it sends reach us while it runs. The arguments go straight to the operating system, never through a
 * shell.
 *
 * @param {string} binary - The path to FFmpeg.
 * @param {readonly string[]} args - Its arguments.
 * @returns {Promise<{ failure: string|null, stderr: Buffer, stdout: Buffer }>} What it printed, and how it failed, if it did. Rejects only if it could not be started.
 */
async function runFfmpeg(binary, args) {

  try {

    const { stderr, stdout } = await execFileAsync(binary, args, {

      encoding: "buffer",
      killSignal: "SIGKILL",
      maxBuffer: FFMPEG_OUTPUT_LIMIT_MIB * 1024 * 1024,
      timeout: FFMPEG_TIMEOUT_SECONDS * 1000
    });

    return { failure: null, stderr, stdout };
  } catch(error) {

    if(error.syscall?.startsWith("spawn")) {

      throw error;
    }

    return { failure: describeFailure(error), stderr: error.stderr, stdout: error.stdout };
  }
}

/**
 * Builds the outcome of a run that failed, with the end of what FFmpeg said about it.
 *
 * @param {string} subject - What was run, worded to open a sentence.
 * @param {string} reason - Why it failed, worded to follow "because".
 * @param {Buffer} stderr - FFmpeg's error output.
 * @returns {Outcome} The outcome.
 */
function failedRun(subject, reason, stderr) {

  const detail = textLines(stderr.toString()).filter((line) => line.trim()).slice(-ERROR_OUTPUT_LINES);

  return { detail, message: subject + " failed because " + reason + "." + (detail.length ? "" : " FFmpeg printed no error text."), passed: false };
}

/**
 * Does a check's work and turns anything that goes wrong along the way into a failed outcome. The checks after it then still run.
 *
 * @param {string} subject - What is being checked, worded to open a sentence.
 * @param {() => Promise<Outcome>} work - The check.
 * @returns {Promise<Outcome>} What the check found.
 */
async function attempt(subject, work) {

  try {

    return await work();
  } catch(error) {

    return { message: subject + " could not be completed. " + error.message, passed: false };
  }
}

/**
 * Checks that a binary has every capability its target needs. The dump is written before anything is judged, because it matters most when the check fails.
 *
 * We ask FFmpeg for all of its lists at once, and wait for every one of them even when one fails. The failure we report is then the first in our own table's order, and
 * not whichever happened to finish first...the same binary gets the same answer every time. We ask about pixel formats one encoder after another, because a binary can
 * have many more of those encoders than there are lists.
 *
 * @param {{ binary: string, dump: string|undefined, libraries: string[], target: string }} options - The binary, where to write its dump if anywhere, the libraries
 *   its header names, and its target.
 * @returns {Promise<Outcome>} What the check found.
 */
async function checkCapabilities({ binary, dump, libraries, target }) {

  const subject = "The capabilities check";

  // Input and output protocols share one list. The set is what keeps us from asking FFmpeg for it once for each kind.
  const options = [...new Set(Object.values(CAPABILITY_LISTS).map(({ option }) => option))];
  const runs = await Promise.all(options.map(async (option) => ({ option, ...(await runFfmpeg(binary, [ "-hide_banner", option ])) })));
  const failed = runs.find(({ failure }) => failure);

  if(failed) {

    return failedRun(subject, failed.failure + " when asked for " + failed.option, failed.stderr);
  }

  const lists = new Map(runs.map(({ option, stdout }) => [ option, stdout.toString() ]));
  const present = new Set(Object.entries(CAPABILITY_LISTS).flatMap(([ kind, { option } ]) => parseList(kind, lists.get(option))));

  for(const encoder of [...present].flatMap((capability) => capability.match(/^encoder (lib\S*)$/)?.[1] ?? [])) {

    const topic = "encoder=" + encoder;
    const { failure, stderr, stdout } = await runFfmpeg(binary, [ "-hide_banner", "-h", topic ]);

    if(failure) {

      return failedRun(subject, failure + " when asked for -h " + topic, stderr);
    }

    for(const capability of parsePixelFormats(encoder, stdout.toString())) {

      present.add(capability);
    }
  }

  if(dump) {

    await writeFile(dump, formatDump(present, libraries));
  }

  return compareCapabilities(present, requiredCapabilities(parseCapabilities(await readFile(CAPABILITIES_FILE, "utf8")), target));
}

/**
 * Runs a command and judges what it wrote.
 *
 * @param {Object} options - The command.
 * @param {readonly string[]} options.args - Its arguments.
 * @param {string} options.binary - The path to FFmpeg.
 * @param {(output: Buffer) => { found: string, passed: boolean } | Promise<{ found: string, passed: boolean }>} options.judge - Judges a run that exited cleanly.
 * @param {string} options.name - The command's name.
 * @returns {Promise<Outcome>} What the command did.
 */
async function checkCommand({ args, binary, judge, name }) {

  const subject = "The " + name + " command";

  return attempt(subject, async () => {

    const { failure, stderr, stdout } = await runFfmpeg(binary, args);

    if(failure) {

      return failedRun(subject, failure, stderr);
    }

    const { found, passed } = await judge(stdout);

    return passed ? { message: subject + " " + found + ".", passed } : failedRun(subject, found, stderr);
  });
}

/**
 * Runs a command that writes a clip, and keeps the clip for the commands that decode it.
 *
 * @param {Object} options - The command.
 * @param {readonly string[]} options.args - Its arguments.
 * @param {string} options.binary - The path to FFmpeg.
 * @param {string} options.directory - Where to keep the clip.
 * @param {string} options.name - The command's name, which the clip's file takes too.
 * @returns {Promise<{ name: string, outcome: Outcome, path: string }>} What the command did, and where its clip is.
 */
async function makeClip({ args, binary, directory, name }) {

  const path = join(directory, name + ".mp4");

  const outcome = await checkCommand({

    args,
    binary,
    judge: async (output) => {

      await writeFile(path, output);

      return judgeFragmentedMp4(output);
    },
    name
  });

  return { name, outcome, path };
}

/**
 * Runs a command that decodes a clip, unless the command that writes the clip failed.
 *
 * @param {Object} options - The command, as checkCommand takes it, and the clip.
 * @param {{ name: string, outcome: Outcome, path: string }} options.clip - The clip it decodes, as makeClip returns it.
 * @returns {Promise<Outcome>} What the command did.
 */
async function checkDecode({ clip, ...command }) {

  return clip.outcome.passed ? checkCommand(command) :
    { message: "The " + command.name + " command did not run because it decodes the clip of the " + clip.name + " command, and that command failed.", passed: false };
}

/**
 * Runs a command that sends its packets to sockets of our own, over SRTP. The sockets are bound before FFmpeg starts and stay bound until we've judged what they
 * received, which leaves no moment when a packet could find nobody listening.
 *
 * @param {Object} options - The command.
 * @param {readonly string[]} options.args - Its arguments, up to the sinks its packets go to.
 * @param {string} options.binary - The path to FFmpeg.
 * @param {(received: { datagrams: Buffer[], name: string, payloadType: number }[]) => { found: string, passed: boolean }} options.judge - Judges what arrived for each
 *   stream.
 * @param {string} options.name - The command's name.
 * @param {readonly { name: string, options: string, packetSize: number, payloadType: number, ssrc: number }[]} options.streams - The streams it sends. The options of one
 *   are what its sink takes beside those that every sink has.
 * @returns {Promise<Outcome>} What the command did.
 */
async function checkStreams({ args, binary, judge, name, streams }) {

  return attempt("The " + name + " command", async () => {

    const received = streams.map((stream) => ({ ...stream, datagrams: [], socket: createSocket("udp4") }));

    try {

      await Promise.all(received.map(async ({ datagrams, socket }) => {

        socket.on("message", (datagram) => datagrams.push(datagram));
        socket.bind(0, LOOPBACK_ADDRESS);

        await once(socket, "listening");
      }));

      const sinks = received.map(({ options, packetSize, payloadType, socket, ssrc }) => {

        const { port } = socket.address();

        return "[f=rtp:" + options + ":payload_type=" + payloadType + ":ssrc=" + ssrc + ":flush_packets=1:packetsize=" + packetSize + ":srtp_out_suite=" + SRTP_SUITE +
          ":srtp_out_params=" + randomBytes(SRTP_KEY_AND_SALT_LENGTH).toString("base64") + "]srtp://" + LOOPBACK_ADDRESS + ":" + port + "?rtcpport=" + port;
      });

      return await checkCommand({

        args: [ ...args, sinks.join("|") ],
        binary,

        // Packets that FFmpeg sent as it finished can still be waiting for us to read them, and we give those a moment before deciding against the stream.
        judge: async () => {

          const deadline = Date.now() + PACKET_WAIT_MS;

          while(!judge(received).passed && (Date.now() < deadline)) {

            await delay(PACKET_POLL_MS);
          }

          return judge(received);
        },
        name
      });
    } finally {

      for(const { socket } of received) {

        socket.close();
      }
    }
  });
}

/**
 * Runs each command a plugin depends on. The clips that some of them write are kept in a temporary directory, because later ones decode them: the low-delay AAC in
 * the recording is how we check what talkback needs, and the video in each clip is how we check that a binary can read what a camera sends. Without that directory none
 * of the commands run, and that is one failure. A command that needs an option our builds add to FFmpeg does not run on an FFmpeg earlier than the first that we build
 * with that option, and we say so in its place.
 *
 * @param {Object} options - The binary.
 * @param {string} options.binary - The path to FFmpeg.
 * @param {string} options.versionText - What FFmpeg printed when asked for its version.
 * @yields {Outcome} What each command did.
 */
async function *checkCommands({ binary, versionText }) {

  let directory;

  try {

    directory = await mkdtemp(join(tmpdir(), "verify-ffmpeg-"));
  } catch(error) {

    yield { message: "The commands did not run because the temporary directory they need could not be made. " + error.message, passed: false };

    return;
  }

  try {

    yield await checkCommand({ args: HARDWARE_PROBE_ARGS, binary, judge: () => ({ found: "finished without an error", passed: true }), name: "hardware-probe" });

    const recording = await makeClip({ args: RECORDING_ARGS, binary, directory, name: "recording" });

    yield recording.outcome;

    const hevcOpus = await makeClip({ args: HEVC_OPUS_ARGS, binary, directory, name: "hevc-opus" });

    yield hevcOpus.outcome;

    yield await checkDecode({

      args: [

        ...COMMON_ARGS, "-codec:a", "libfdk_aac", "-i", recording.path, "-map", "0:a:0",
        ...FDK_AAC_ARGS, "-vbr", "4", "-flags", "+global_header", "-ar", "16000", "-ac", "1", "-f", "adts", "pipe:1"
      ],
      binary,
      clip: recording,
      judge: (output) => judgeBytes(output, "audio"),
      name: "talkback-decode"
    });

    yield await checkStreams({ args: LIVE_VIEW_ARGS, binary, judge: judgeDatagrams, name: "srtp-live-view", streams: LIVE_VIEW_STREAMS });

    const reason = "it needs an option that our builds have from FFmpeg " + OPUS_CLOCK_FIRST_VERSION + " on, and this FFmpeg is earlier";

    yield predatesOpusClock(versionText) ? { message: "The opus-clock command did not run because " + reason + ".", passed: null } :
      await checkStreams({ args: OPUS_CLOCK_ARGS, binary, judge: ([stream]) => judgeOpusClock(stream), name: "opus-clock", streams: OPUS_CLOCK_STREAMS });

    for(const { clip, decoder, name } of [

      { clip: recording, decoder: "h264", name: "h264-decode" },
      { clip: hevcOpus, decoder: "hevc", name: "hevc-decode" }
    ]) {

      yield await checkDecode({

        args: [

          ...COMMON_ARGS, "-codec:v", decoder, "-i", clip.path, "-map", "0:v:0", "-filter:v", "scale=" + DECODED_FRAME.width + ":" + DECODED_FRAME.height,
          "-pix_fmt", DECODED_FRAME.pixelFormat, "-f", "rawvideo", "pipe:1"
        ],
        binary,
        clip,
        judge: judgeFrames,
        name
      });
    }

    yield await checkCommand({ args: HTTPS_READ_ARGS, binary, judge: (output) => judgeBytes(output, "the file it read"), name: "https-read" });
  } finally {

    // Something else can have a file open for a while after we're done with it, a virus scanner on Windows for one. The retries outlast most of that. When they don't, we
    // say what we left behind and carry on, because a file someone else has open says nothing about the binary.
    try {

      await rm(directory, { force: true, maxRetries: 5, recursive: true });
    } catch(error) {

      console.error("The temporary directory " + directory + " could not be removed, and was left behind. " + error.message);
    }
  }
}

/**
 * Runs every check on a binary, in order. A failed check never keeps the next one from running, unless there is nothing left to check: the file can't be read, or the
 * operating system won't start it. When we were asked for the file alone, we end by saying what that left out, because nobody should take it for the whole check.
 *
 * @param {{ binary: string, dump: string|undefined, ffmpegVersion: string|undefined, fileOnly: boolean, target: string }} options - The command line's options.
 * @yields {Outcome} What each check found.
 */
async function *verify({ binary, dump, ffmpegVersion, fileOnly, target }) {

  let bytes;

  try {

    bytes = await readFile(binary);
  } catch(error) {

    yield { message: "There is no binary to check. " + error.message, passed: false };

    return;
  }

  const header = readHeader(bytes);

  yield checkTarget(header, target);
  yield checkStatic(header, target);

  if(fileOnly) {

    yield { message: "The binary was not run. Its version, what it can do and the commands were not checked.", passed: null };

    return;
  }

  let run;

  try {

    run = await runFfmpeg(binary, [ "-hide_banner", "-version" ]);
  } catch(error) {

    yield { message: "The binary could not be started, and no further check can run. " + error.message, passed: false };

    return;
  }

  const versionText = run.stdout.toString();

  yield run.failure ? failedRun("The version check", run.failure, run.stderr) : checkVersion(versionText, ffmpegVersion);
  yield await attempt("The capabilities check", async () => checkCapabilities({ binary, dump, libraries: header.libraries, target }));
  yield* checkCommands({ binary, versionText });
}

/**
 * Words the verdict that opens an outcome's line.
 *
 * @param {boolean|null} passed - Whether the binary passed, as the outcome has it.
 * @returns {string} The verdict.
 */
function describeVerdict(passed) {

  if(passed === null) {

    return "SKIP";
  }

  return passed ? "PASS" : "FAIL";
}

/**
 * Runs the command line and prints what every check found.
 *
 * @param {string[]} args - The arguments that follow the script's name.
 * @returns {Promise<number>} The exit code.
 */
async function main(args) {

  let options;

  try {

    options = parseArguments(args);
  } catch(error) {

    if(!(error instanceof UsageError)) {

      throw error;
    }

    console.error(error.message + "\n\n" + USAGE);

    return EXIT_USAGE;
  }

  let exitCode = EXIT_PASSED;

  for await(const { detail = [], message, passed } of verify(options)) {

    console.log([ describeVerdict(passed) + " " + message, ...detail.map((line) => "  " + line) ].join("\n"));

    if(passed === false) {

      exitCode = EXIT_FAILED;
    }
  }

  return exitCode;
}

/* We run the checks only when this file is the program Node.js was asked to run, which leaves the tests free to import the functions above without starting anything. A
 * Node.js too old to tell us whether it is would have us check nothing and exit 0, which reads as a pass...we fail there instead.
 */
if(import.meta.main === undefined) {

  console.log("FAIL The checks could not run. They need Node.js 24.2 or later.");
  process.exitCode = EXIT_FAILED;
} else if(import.meta.main) {

  process.exitCode = await main(process.argv.slice(2));
}
