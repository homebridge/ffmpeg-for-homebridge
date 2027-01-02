/* Copyright(C) 2026-2027, The Homebridge Team. All rights reserved.
 *
 * verify-ffmpeg.test.mjs: Tests for the check every FFmpeg binary must pass.
 *
 * Every input here is made up, built from fixed bytes and short excerpts of text...no test runs FFmpeg. We write offsets and values out as the formats define them
 * rather than importing the script's own constants, because a test that shared a wrong constant with the script would agree with it.
 */
import { checkStatic, checkTarget, checkVersion, compareCapabilities, formatDump, judgeBytes, judgeDatagrams, judgeFragmentedMp4, judgeFrames, judgeOpusClock,
  parseArguments, parseCapabilities, parseList, parsePixelFormats, predatesOpusClock, readHeader, requiredCapabilities } from "./verify-ffmpeg.mjs";
import { describe, test } from "node:test";
import { isAbsolute, join, resolve } from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";

const SCRIPT = fileURLToPath(new URL("verify-ffmpeg.mjs", import.meta.url));

// A directory that is never there.
const NO_SUCH_DIRECTORY = join(tmpdir(), "verify-ffmpeg-no-such-directory");

// The line endings a list or a file can reach us with.
const LINE_ENDINGS = [ [ "LF", "\n" ], [ "CRLF", "\r\n" ] ];

// The processor numbers each executable format uses.
const ELF_ARM = 0x28;
const ELF_ARM64 = 0xb7;
const ELF_X64 = 0x3e;
const MACHO_ARM64 = 0x100000c;
const MACHO_X64 = 0x1000007;
const PE_ARM64 = 0xaa64;
const PE_X64 = 0x8664;

// The Mach-O load commands that name a library.
const MACHO_LIBRARY_COMMANDS = [ [ "normal", 0xc ], [ "weak", 0x80000018 ], [ "re-export", 0x8000001f ], [ "lazy", 0x20 ], [ "upward", 0x80000023 ] ];

// A library that is part of macOS, and the interpreter a dynamic Linux binary asks for. The macOS name fills its load command exactly, which leaves a file that ends
// with it no byte to spare.
const MACOS_LIBRARY = "/usr/lib/libc++.1.dylib";
const LINUX_INTERPRETER = "/lib/ld-musl-x86_64.so.1";

/**
 * Builds an ELF file: a header, one loadable segment, and an entry for a program interpreter when there is one.
 */
function elf({ byteOrder = 1, elfClass = 2, interpreter = null, machine = ELF_X64 } = {}) {

  const count = (interpreter === null) ? 1 : 2;
  const header = Buffer.alloc(64 + (count * 56));

  header.write("\x7fELF", 0, "latin1");
  header.writeUInt8(elfClass, 4);
  header.writeUInt8(byteOrder, 5);
  header.writeUInt16LE(2, 16);
  header.writeUInt16LE(machine, 18);
  header.writeBigUInt64LE(64n, 32);
  header.writeUInt16LE(56, 54);
  header.writeUInt16LE(count, 56);
  header.writeUInt32LE(1, 64);

  if(interpreter === null) {

    return header;
  }

  const text = Buffer.from(interpreter + "\0");

  header.writeUInt32LE(3, 120);
  header.writeBigUInt64LE(BigInt(header.length), 128);
  header.writeBigUInt64LE(BigInt(text.length), 152);

  return Buffer.concat([ header, text ]);
}

/**
 * Builds a Mach-O load command that names a library.
 */
function libraryCommand(name, type = 0xc) {

  const command = Buffer.alloc(24 + (Math.ceil((name.length + 1) / 8) * 8));

  command.writeUInt32LE(type, 0);
  command.writeUInt32LE(command.length, 4);
  command.writeUInt32LE(24, 8);
  command.write(name, 24);

  return command;
}

/**
 * Builds a Mach-O build-version command. Its SDK version is always one no minimum here uses, so reading the wrong field shows.
 */
function buildVersionCommand({ major = 15, minor = 0, patch = 0, platform = 1 } = {}) {

  const command = Buffer.alloc(24);

  command.writeUInt32LE(0x32, 0);
  command.writeUInt32LE(command.length, 4);
  command.writeUInt32LE(platform, 8);
  command.writeUInt32LE((major * 0x10000) + (minor * 0x100) + patch, 12);
  command.writeUInt32LE(99 * 0x10000, 16);

  return command;
}

/**
 * Builds the shortest Mach-O load command there can be, which is a type and a size. Its type is zero, which no real command has.
 */
function emptyCommand() {

  const command = Buffer.alloc(8);

  command.writeUInt32LE(command.length, 4);

  return command;
}

/**
 * Builds a thin Mach-O file from its load commands.
 */
function machO({ commands = [ buildVersionCommand(), libraryCommand(MACOS_LIBRARY) ], machine = MACHO_ARM64, magic = 0xfeedfacf } = {}) {

  const header = Buffer.alloc(32);

  header.writeUInt32LE(magic, 0);
  header.writeUInt32LE(machine, 4);
  header.writeUInt32LE(2, 12);
  header.writeUInt32LE(commands.length, 16);

  return Buffer.concat([ header, ...commands ]);
}

/**
 * Builds a PE file with a code section and, after it, one that holds the import tables. That one loads at an address that is nowhere near its place in the file. The size
 * each section gives for itself in memory is always too small to hold anything, so reading it in place of the size in the file shows.
 */
function pe({ delayed = [], directoryCount = 16, imports = [], machine = PE_X64, magic = 0x20b } = {}) {

  const address = 0x3000;
  const fileStart = 0x240;
  const names = [ ...imports, ...delayed ];
  const delayedStart = (imports.length + 1) * 20;
  const namesStart = delayedStart + ((delayed.length + 1) * 32);
  const tables = Buffer.alloc(namesStart);
  const addresses = [];

  let next = address + namesStart;

  for(const name of names) {

    addresses.push(next);
    next += name.length + 1;
  }

  for(const index of imports.keys()) {

    tables.writeUInt32LE(addresses[index], (index * 20) + 12);
  }

  for(const index of delayed.keys()) {

    tables.writeUInt32LE(1, delayedStart + (index * 32));
    tables.writeUInt32LE(addresses[imports.length + index], delayedStart + (index * 32) + 4);
  }

  const contents = Buffer.concat([ tables, Buffer.from(names.map((name) => name + "\0").join("")) ]);
  const headers = Buffer.alloc(fileStart);

  headers.write("MZ", 0, "latin1");
  headers.writeUInt32LE(0x80, 0x3c);
  headers.write("PE\0\0", 0x80, "latin1");
  headers.writeUInt16LE(machine, 0x84);
  headers.writeUInt16LE(2, 0x86);
  headers.writeUInt16LE(240, 0x94);
  headers.writeUInt16LE(magic, 0x98);
  headers.writeUInt32LE(directoryCount, 0x98 + 108);

  if(imports.length) {

    headers.writeUInt32LE(address, 0x98 + 112 + 8);
  }

  if(delayed.length) {

    headers.writeUInt32LE(address + delayedStart, 0x98 + 112 + (13 * 8));
  }

  // The section table: a small code section that sits at the end of the headers, then the section that holds the import tables.
  for(const [ index, section ] of [ { address: 0x1000, offset: fileStart - 64, size: 64 }, { address, offset: fileStart, size: contents.length } ].entries()) {

    const entry = 0x98 + 240 + (index * 40);

    headers.writeUInt32LE(1, entry + 8);
    headers.writeUInt32LE(section.address, entry + 12);
    headers.writeUInt32LE(section.size, entry + 16);
    headers.writeUInt32LE(section.offset, entry + 20);
  }

  return Buffer.concat([ headers, contents ]);
}

/**
 * Builds an MP4 box. A size may be given to stand in for the real one.
 */
function box(type, payload = "", size = 8 + payload.length) {

  const bytes = Buffer.from("\0\0\0\0" + type + payload, "latin1");

  bytes.writeUInt32BE(size, 0);

  return bytes;
}

/**
 * Builds a packet with a given second byte, and with the sequence number and the timestamp that the clock of a stream is read from.
 */
function packet(second, { sequenceNumber = 1, timestamp = 0 } = {}) {

  const bytes = Buffer.from([ 0x80, second, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1 ]);

  bytes.writeUInt16BE(sequenceNumber, 2);
  bytes.writeUInt32BE(timestamp, 4);

  return bytes;
}

/**
 * Runs the script as a program, the way a build or a workflow does. The variables given join those of our own environment.
 */
async function runScript(args, variables = {}) {

  return new Promise((settle) => {

    execFile(process.execPath, [ SCRIPT, ...args ], { env: { ...process.env, ...variables } }, (error, stdout, stderr) => {

      settle({ code: error ? error.code : 0, stderr, stdout });
    });
  });
}

/**
 * Finds the outcomes in what the script printed: the line that opens with a verdict, and the detail under it.
 */
function readOutcomes(stdout) {

  return stdout.split(/^(?=PASS |FAIL )/m).map((text) => {

    const [ line, ...detail ] = text.trimEnd().split(/\r?\n/);

    return { detail, line };
  });
}

describe("readHeader reads an ELF file", () => {

  for(const [ name, machine ] of [ [ "AArch64", ELF_ARM64 ], [ "x86-64", ELF_X64 ] ]) {

    test("a static file for " + name, () => {

      assert.deepEqual(readHeader(elf({ machine })),
        { format: "ELF", found: "a file in the ELF format for " + name, interpreter: null, libraries: [], machine: name, minimumMacOS: null });
    });

    test("a dynamic file for " + name, () => {

      const header = readHeader(elf({ interpreter: LINUX_INTERPRETER, machine }));

      assert.equal(header.format, "ELF");
      assert.equal(header.interpreter, LINUX_INTERPRETER);
      assert.equal(header.machine, name);
    });
  }
});

describe("readHeader reads a Mach-O file", () => {

  for(const [ name, machine ] of [ [ "arm64", MACHO_ARM64 ], [ "x86_64", MACHO_X64 ] ]) {

    test("a file for " + name, () => {

      assert.deepEqual(readHeader(machO({ machine })), {

        format: "Mach-O",
        found: "a file in the Mach-O format for " + name,
        interpreter: null,
        libraries: [MACOS_LIBRARY],
        machine: name,
        minimumMacOS: "15.0"
      });
    });
  }

  for(const [ kind, type ] of MACHO_LIBRARY_COMMANDS) {

    test("a library named by a " + kind + " command", () => {

      const commands = [ libraryCommand("/usr/lib/libSystem.B.dylib"), libraryCommand("@rpath/libexample.dylib", type) ];

      assert.deepEqual(readHeader(machO({ commands })).libraries, [ "/usr/lib/libSystem.B.dylib", "@rpath/libexample.dylib" ]);
    });
  }

  test("a command that names something other than a library to load", () => {

    // A file's own name for itself, and then a directory to search. Each is a command with the layout of one that names a library.
    const commands = [ libraryCommand("/usr/local/lib/libself.dylib", 0xd), libraryCommand("/usr/local/lib", 0x8000001c), libraryCommand(MACOS_LIBRARY) ];

    assert.deepEqual(readHeader(machO({ commands })).libraries, [MACOS_LIBRARY]);
  });

  test("a command that is nothing but its type and its size", () => {

    assert.deepEqual(readHeader(machO({ commands: [ emptyCommand(), libraryCommand(MACOS_LIBRARY) ] })).libraries, [MACOS_LIBRARY]);
  });

  test("the minimum macOS, with a patch number only when there is one", () => {

    assert.equal(readHeader(machO({ commands: [buildVersionCommand({ major: 14, minor: 2 })] })).minimumMacOS, "14.2");
    assert.equal(readHeader(machO({ commands: [buildVersionCommand({ major: 15, minor: 0, patch: 1 })] })).minimumMacOS, "15.0.1");
  });

  test("no minimum macOS when the file states none, or states one for another platform", () => {

    assert.equal(readHeader(machO({ commands: [libraryCommand(MACOS_LIBRARY)] })).minimumMacOS, null);
    assert.equal(readHeader(machO({ commands: [buildVersionCommand({ platform: 2 })] })).minimumMacOS, null);
  });
});

describe("readHeader reads a PE file", () => {

  test("the libraries it loads at the start and those it loads later", () => {

    assert.deepEqual(readHeader(pe({ delayed: [ "later.dll", "last.dll" ], imports: [ "KERNEL32.dll", "msvcrt.dll" ] })), {

      format: "PE32+",
      found: "a file in the PE32+ format for x86-64",
      interpreter: null,
      libraries: [ "KERNEL32.dll", "msvcrt.dll", "later.dll", "last.dll" ],
      machine: "x86-64",
      minimumMacOS: null
    });
  });

  test("a file that names no library", () => {

    assert.deepEqual(readHeader(pe()).libraries, []);
  });

  test("a file with too few directories to have one for libraries it loads later", () => {

    assert.deepEqual(readHeader(pe({ delayed: ["later.dll"], directoryCount: 13, imports: ["KERNEL32.dll"] })).libraries, ["KERNEL32.dll"]);
  });
});

describe("readHeader refuses a file that can't be a target's binary", () => {

  const dosFile = Buffer.alloc(0x100);
  const noSection = pe({ imports: ["KERNEL32.dll"] });
  const pastSection = pe({ imports: ["KERNEL32.dll"] });
  const shortCommand = machO();
  const unendedName = libraryCommand(MACOS_LIBRARY);

  dosFile.write("MZ", 0, "latin1");
  dosFile.writeUInt32LE(0x80, 0x3c);

  // An import table at an address that no section covers, and one at the first address past the code section, whose bytes end in the file where the real table starts.
  // Then a load command that claims to take no space, and one whose name runs into the command after it.
  noSection.writeUInt32LE(0x9000, 0x98 + 112 + 8);
  pastSection.writeUInt32LE(0x1000 + 64, 0x98 + 112 + 8);
  shortCommand.writeUInt32LE(0, 32 + 4);
  unendedName.write("x", unendedName.length - 1);

  for(const [ name, bytes, found ] of [

    [ "a universal Mach-O file", Buffer.from([ 0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2 ]), "a universal Mach-O file" ],
    [ "a universal Mach-O file with 64-bit offsets", Buffer.from([ 0xca, 0xfe, 0xba, 0xbf, 0, 0, 0, 2 ]), "a universal Mach-O file" ],
    [ "a 32-bit Mach-O file", machO({ magic: 0xfeedface }), "a 32-bit Mach-O file" ],
    [ "a 32-bit ELF file", elf({ elfClass: 1, machine: 3 }), "a 32-bit ELF file" ],
    [ "a 32-bit ARM ELF file", elf({ elfClass: 1, machine: ELF_ARM }), "a 32-bit ELF file" ],
    [ "a big-endian ELF file", elf({ byteOrder: 2 }), "a big-endian ELF file" ],
    [ "a 32-bit PE file", pe({ machine: 0x14c, magic: 0x10b }), "a 32-bit PE file" ],
    [ "a PE file of an unknown type", pe({ magic: 0x107 }), "a PE file of an unknown type" ],
    [ "a DOS file", dosFile, "a DOS or Windows file with no PE header" ],
    [ "a PE file whose import table is nowhere", noSection, "a damaged or incomplete Windows file" ],
    [ "a PE file whose import table starts where a section ends", pastSection, "a damaged or incomplete Windows file" ],
    [ "a Mach-O file whose load commands never advance", shortCommand, "a damaged or incomplete Mach-O file" ],
    [ "a Mach-O file with a library name that has no end", machO({ commands: [ unendedName, buildVersionCommand() ] }), "a damaged or incomplete Mach-O file" ],
    [ "a Mach-O file with a library name that ends in the next command", machO({ commands: [ unendedName, emptyCommand() ] }), "a damaged or incomplete Mach-O file" ],
    [ "bytes of no format", Buffer.from("#!/bin/sh\nexit 0\n"), "a file that is not an executable of any kind we know" ],
    [ "no bytes at all", Buffer.alloc(0), "a file that is not an executable of any kind we know" ]
  ]) {

    test(name, () => {

      assert.deepEqual(readHeader(bytes), { format: null, found, interpreter: null, libraries: [], machine: null, minimumMacOS: null });
    });
  }

  for(const [ name, bytes ] of [

    [ "ELF", elf({ interpreter: LINUX_INTERPRETER }) ], [ "Mach-O", machO() ], [ "Windows", pe({ delayed: ["later.dll"], imports: ["KERNEL32.dll"] }) ]
  ]) {

    // Each of these files ends with the last byte we need from it, which means that every shorter copy is missing something.
    test("the " + name + " file cut short anywhere", () => {

      assert.notEqual(readHeader(bytes).format, null);

      for(let length = 0; length < bytes.length; length++) {

        assert.equal(readHeader(bytes.subarray(0, length)).format, null, "The first " + length + " bytes must not read as a whole file.");
      }

      assert.equal(readHeader(bytes.subarray(0, bytes.length - 1)).found, "a damaged or incomplete " + name + " file");
    });
  }
});

describe("checkTarget", () => {

  const files = {

    "darwin-arm64": machO({ machine: MACHO_ARM64 }),
    "linux-aarch64": elf({ machine: ELF_ARM64 }),
    "linux-x86_64": elf({ machine: ELF_X64 }),
    "windows-x86_64": pe({ imports: ["KERNEL32.dll"] })
  };

  for(const target of Object.keys(files)) {

    test(target + " takes its own binary and no other target's", () => {

      for(const [ source, bytes ] of Object.entries(files)) {

        assert.equal(checkTarget(readHeader(bytes), target).passed, source === target, source + " checked as " + target);
      }
    });
  }

  for(const [ version, minimum, passed ] of [

    [ "9.0", { major: 9 }, true ],
    [ "14.7", { major: 14, minor: 7 }, true ],
    [ "15.0", { major: 15 }, true ],
    [ "15.7.1", { major: 15, minor: 7, patch: 1 }, true ],
    [ "26.0", { major: 26 }, true ],
    [ "26.0.1", { major: 26, patch: 1 }, false ],
    [ "26.1", { major: 26, minor: 1 }, false ],
    [ "27.0", { major: 27 }, false ]
  ]) {

    test("a binary for darwin-arm64 that needs macOS " + version + (passed ? " passes" : " fails"), () => {

      const outcome = checkTarget(readHeader(machO({ commands: [buildVersionCommand(minimum)], machine: MACHO_ARM64 })), "darwin-arm64");

      assert.equal(outcome.passed, passed);
      assert.ok(outcome.message.includes("macOS " + version));

      // A failure ends by naming the oldest macOS we serve, which is what the reader of a failed build goes by. A pass has no such clause.
      assert.equal(outcome.message.endsWith(", and we serve macOS 26.0."), !passed);
    });
  }

  test("a binary for darwin-arm64 that states no minimum fails", () => {

    const outcome = checkTarget(readHeader(machO({ commands: [libraryCommand(MACOS_LIBRARY)], machine: MACHO_ARM64 })), "darwin-arm64");

    assert.equal(outcome.passed, false);
    assert.match(outcome.message, /does not say which macOS it needs/);
  });

  test("a Mac binary for an Intel processor fails, and the message names that processor", () => {

    const outcome = checkTarget(readHeader(machO({ machine: MACHO_X64 })), "darwin-arm64");

    assert.equal(outcome.passed, false);
    assert.equal(outcome.message, "The target check found a file in the Mach-O format for x86_64, and darwin-arm64 needs a file in the Mach-O format for arm64.");
  });

  test("a failure says what was found and what was needed", () => {

    assert.equal(checkTarget(readHeader(pe({ machine: PE_ARM64 })), "windows-x86_64").message,
      "The target check found a file in the PE32+ format for machine type 0xaa64, and windows-x86_64 needs a file in the PE32+ format for x86-64.");
    assert.equal(checkTarget(readHeader(elf({ elfClass: 1, machine: ELF_ARM })), "linux-aarch64").message,
      "The target check found a 32-bit ELF file, and linux-aarch64 needs a file in the ELF format for AArch64.");
  });
});

describe("checkStatic", () => {

  const foreignMac = [ libraryCommand(MACOS_LIBRARY), libraryCommand("/usr/local/lib/libx264.dylib") ];

  for(const [ target, contained, dependent ] of [

    [ "darwin-arm64", machO({ machine: MACHO_ARM64 }), machO({ commands: foreignMac, machine: MACHO_ARM64 }) ],
    [ "linux-aarch64", elf({ machine: ELF_ARM64 }), elf({ interpreter: LINUX_INTERPRETER, machine: ELF_ARM64 }) ],
    [ "linux-x86_64", elf({ machine: ELF_X64 }), elf({ interpreter: LINUX_INTERPRETER, machine: ELF_X64 }) ],
    [ "windows-x86_64", pe({ imports: ["KERNEL32.dll"] }), pe({ imports: ["libx264.dll"] }) ]
  ]) {

    test(target + " takes a self-contained binary and refuses one that is not", () => {

      assert.equal(checkStatic(readHeader(contained), target).passed, true);
      assert.equal(checkStatic(readHeader(dependent), target).passed, false);
    });
  }

  for(const [ name, bytes, target, found ] of [

    [ "no library", pe(), "windows-x86_64", "no library named" ],
    [ "one library", machO(), "darwin-arm64", "1 library named, which is part of macOS" ],
    [ "several libraries", pe({ imports: [ "KERNEL32.dll", "msvcrt.dll" ] }), "windows-x86_64", "2 libraries named, all of them part of Windows" ]
  ]) {

    test("the sentence for " + name, () => {

      assert.equal(checkStatic(readHeader(bytes), target).message, "The static check found " + found + ".");
    });
  }

  test("Linux allows no program interpreter", () => {

    assert.equal(checkStatic(readHeader(elf()), "linux-x86_64").passed, true);

    const outcome = checkStatic(readHeader(elf({ interpreter: LINUX_INTERPRETER })), "linux-x86_64");

    assert.equal(outcome.passed, false);
    assert.ok(outcome.message.includes(LINUX_INTERPRETER));
  });

  test("macOS allows the system's own libraries", () => {

    const commands = [ "/usr/lib/libSystem.B.dylib", "/System/Library/Frameworks/Metal.framework/Versions/A/Metal" ].map((name) => libraryCommand(name));

    assert.equal(checkStatic(readHeader(machO({ commands })), "darwin-arm64").passed, true);
  });

  for(const name of [

    "/usr/local/lib/libx264.dylib", "/opt/homebrew/lib/libx265.dylib", "@rpath/libopus.dylib", "/usr/library/libdav1d.dylib", "/Library/System/Library/libz.dylib"
  ]) {

    test("macOS refuses " + name, () => {

      const outcome = checkStatic(readHeader(machO({ commands: [ libraryCommand(MACOS_LIBRARY), libraryCommand(name) ] })), "darwin-arm64");

      assert.equal(outcome.passed, false);
      assert.ok(outcome.message.includes(name));
      assert.ok(!outcome.message.includes(MACOS_LIBRARY), "Only what is refused is named.");
    });
  }

  test("Windows allows the libraries on our list, whatever their case", () => {

    assert.equal(checkStatic(readHeader(pe({ delayed: ["Ole32.DLL"], imports: [ "KERNEL32.dll", "msvcrt.dll", "WS2_32.DLL" ] })), "windows-x86_64").passed, true);
  });

  test("Windows allows its C library by how the names open, whatever their case", () => {

    const imports = [ "Secur32.dll", "api-ms-win-crt-runtime-l1-1-0.dll", "API-MS-Win-CRT-Heap-L1-1-0.DLL" ];

    assert.equal(checkStatic(readHeader(pe({ imports })), "windows-x86_64").passed, true);
  });

  for(const [ name, options ] of [

    [ "libstdc++-6.dll", { imports: [ "KERNEL32.dll", "libstdc++-6.dll" ] } ],
    [ "libc++.dll", { imports: [ "KERNEL32.dll", "libc++.dll" ] } ],
    [ "libunwind.dll", { imports: [ "KERNEL32.dll", "libunwind.dll" ] } ],
    [ "not-api-ms-win-crt-heap-l1-1-0.dll", { imports: [ "KERNEL32.dll", "not-api-ms-win-crt-heap-l1-1-0.dll" ] } ],
    [ "libvpl.dll", { delayed: ["libvpl.dll"], imports: ["KERNEL32.dll"] } ]
  ]) {

    test("Windows refuses " + name, () => {

      const outcome = checkStatic(readHeader(pe(options)), "windows-x86_64");

      assert.equal(outcome.passed, false);
      assert.ok(outcome.message.includes(name));
    });
  }

  test("a file the rule can't read fails, though the rule finds nothing in it", () => {

    assert.equal(checkStatic(readHeader(elf({ interpreter: LINUX_INTERPRETER })), "darwin-arm64").passed, false);
    assert.equal(checkStatic(readHeader(Buffer.alloc(0)), "linux-x86_64").passed, false);
  });
});

describe("checkVersion", () => {

  const printed = "ffmpeg version 8.0-example Copyright (c) 2000-2025 the FFmpeg developers\nbuilt with an example compiler\n";

  for(const [ expected, passed ] of [

    [ undefined, true ], [ "8.0", true ], [ "8.0-example", true ], [ "8", false ], [ "8.0-exam", false ], [ "8.0.1", false ], [ "9.1", false ]
  ]) {

    test("8.0-example " + (passed ? "matches " : "does not match ") + (expected ?? "any version"), () => {

      const outcome = checkVersion(printed, expected);

      assert.equal(outcome.passed, passed);
      assert.ok(outcome.message.includes("8.0-example"));
    });
  }

  test("a later release of the same version does not match", () => {

    assert.equal(checkVersion("ffmpeg version 8.0.1 Copyright (c) 2000-2025\n", "8.0").passed, false);
  });

  test("text with no version fails, whether or not one was expected", () => {

    assert.equal(checkVersion("", undefined).passed, false);
    assert.equal(checkVersion("a note\nffmpeg version 8.0 Copyright (c) 2000-2025\n", "8.0").passed, false);
  });
});

describe("predatesOpusClock", () => {

  for(const [ version, earlier ] of [

    [ "8.0", true ], [ "9.0", true ], [ "9.1", false ], [ "9.1.1", false ], [ "10.0", false ], [ "N-120000-gabcdef", false ], [ "n8.0-12-gabcdef", false ]
  ]) {

    for(const printed of [ version, version + "-example" ]) {

      test("FFmpeg " + printed + (earlier ? " is from before the option" : " is not from before the option"), () => {

        assert.equal(predatesOpusClock("ffmpeg version " + printed + " Copyright (c) 2000-2025 the FFmpeg developers\n"), earlier);
      });
    }
  }

  test("text with no version in it is not from before the option", () => {

    assert.equal(predatesOpusClock(""), false);
    assert.equal(predatesOpusClock("8.0\nffmpeg version 8.0 Copyright (c) 2000-2025\n"), false);
  });
});

describe("parseList", () => {

  const codecs = [

    "Encoders:", " V..... = Video", " A..... = Audio", " .F.... = Frame-level multithreading", " ------",
    " V....D libx264              libx264 H.264 / AVC / MPEG-4 AVC / MPEG-4 part 10 (codec h264)",
    " A....D libfdk_aac           Fraunhofer FDK AAC (codec aac)", ""
  ];

  const filters = [

    "Filters:", "  T.. = Timeline support", "  .S. = Slice threading", "  A = Audio input/output", "  V = Video input/output",
    "  N = Dynamic number and/or type of input/output", "  | = Source or sink filter"
  ];

  const filterRows = [

    " TS scale             V->V       Scale the input video size and/or convert the image format.",
    " .. testsrc2          |->V       Generate another test pattern.",
    " .. anullsink         A->|       Do absolutely nothing with the input audio.",
    " TS overlay           VV->V      Overlay a video source on top of the input.",
    " .. amix              N->A       Audio mixing.", ""
  ];

  const formats = [ "Formats:", " D.. = Demuxing supported", " .E. = Muxing supported", " ..d = Is a device", " ---" ];

  const protocols = [ "Supported file protocols:", "Input:", "  crypto", "  https", "Output:", "  crypto", "  srtp", "" ];

  const cases = [

    [ "encoders", "encoder", codecs, [ "encoder libx264", "encoder libfdk_aac" ] ],
    [ "decoders", "decoder", codecs, [ "decoder libx264", "decoder libfdk_aac" ] ],
    [ "encoders with nothing under the legend", "encoder", codecs.slice(0, 5), [] ],
    [ "encoders with no line that ends the legend", "encoder", codecs.slice(0, 4), [] ],
    [ "filters", "filter", [ ...filters, ...filterRows ], [ "filter scale", "filter testsrc2", "filter anullsink", "filter overlay", "filter amix" ] ],
    [ "filters whose legend ends with dashes", "filter", [ ...filters, "  ------", ...filterRows.slice(0, 1) ], ["filter scale"] ],
    [ "filters with nothing under the legend", "filter", filters, [] ],
    [ "demuxers, with a device and a format of several names", "demuxer",
      [ ...formats, " D   aac             raw ADTS AAC", " D d lavfi           Libavfilter virtual input device", " D   mov,mp4,m4a,3gp,3g2,mj2 QuickTime / MOV", "" ],
      [ "demuxer aac", "demuxer lavfi", "demuxer mov", "demuxer mp4", "demuxer m4a", "demuxer 3gp", "demuxer 3g2", "demuxer mj2" ] ],
    [ "muxers, with a device", "muxer", [ ...formats, "  E  mp4             MP4 (MPEG-4 Part 14)", "  Ed exampledevice   Example output device", "" ],
      [ "muxer mp4", "muxer exampledevice" ] ],
    [ "muxers with nothing under the legend", "muxer", formats, [] ],
    [ "input protocols", "input-protocol", protocols, [ "input-protocol crypto", "input-protocol https" ] ],
    [ "output protocols", "output-protocol", protocols, [ "output-protocol crypto", "output-protocol srtp" ] ],
    [ "output protocols when there are none", "output-protocol", protocols.slice(0, 5), [] ],
    [ "bitstream filters", "bsf", [ "Bitstream filters:", "aac_adtstoasc", "h264_mp4toannexb", "" ], [ "bsf aac_adtstoasc", "bsf h264_mp4toannexb" ] ],
    [ "hardware acceleration methods", "hwaccel", [ "Hardware acceleration methods:", "videotoolbox", "", "" ], ["hwaccel videotoolbox"] ],
    [ "hardware acceleration methods when there are none", "hwaccel", [ "Hardware acceleration methods:", "", "" ], [] ]
  ];

  for(const [ ending, separator ] of LINE_ENDINGS) {

    for(const [ name, kind, lines, expected ] of cases) {

      test(name + ", with " + ending, () => {

        assert.deepEqual(parseList(kind, lines.join(separator)), expected);
      });
    }
  }
});

describe("parsePixelFormats", () => {

  const help = [ "Encoder libexample [An example encoder]:", "    General capabilities: dr1 delay threads ", "    Threading capabilities: other" ];

  for(const [ ending, separator ] of LINE_ENDINGS) {

    for(const [ name, lines, expected ] of [

      [ "an encoder with several", [ ...help, "    Supported pixel formats: yuv420p yuv420p10le gray", "libexample AVOptions:", "  -preset  <string>", "" ],
        [ "pixel-format libexample:yuv420p", "pixel-format libexample:yuv420p10le", "pixel-format libexample:gray" ] ],
      [ "an encoder with one", [ ...help, "    Supported pixel formats: yuv420p", "" ], ["pixel-format libexample:yuv420p"] ],
      [ "an encoder with none", [ ...help, "    Supported sample formats: s16 flt", "" ], [] ],
      [ "an encoder FFmpeg does not know", [ "Codec 'libexample' is not recognized by FFmpeg.", "" ], [] ]
    ]) {

      test(name + ", with " + ending, () => {

        assert.deepEqual(parsePixelFormats("libexample", lines.join(separator)), expected);
      });
    }
  }
});

describe("the capabilities file", () => {

  for(const [ ending, separator ] of LINE_ENDINGS) {

    test("reads plain and target-scoped lines and skips the rest, with " + ending, () => {

      const lines = [ "# A comment.", "", "encoder libx264", "  ", "hwaccel   qsv  windows-x86_64", "demuxer v4l2 linux-aarch64 linux-x86_64",
        "pixel-format libx265:yuv420p10le", "" ];

      assert.deepEqual(parseCapabilities(lines.join(separator)), [

        { capability: "encoder libx264", targets: [] },
        { capability: "hwaccel qsv", targets: ["windows-x86_64"] },
        { capability: "demuxer v4l2", targets: [ "linux-aarch64", "linux-x86_64" ] },
        { capability: "pixel-format libx265:yuv420p10le", targets: [] }
      ]);
    });
  }

  for(const [ name, line, reason ] of [

    [ "an unknown kind", "codec libx264", /names an unknown kind, codec\.$/ ],
    [ "a kind that only a dump has", "library KERNEL32.dll", /names an unknown kind, library\.$/ ],
    [ "a kind that is only a property every object has", "constructor libx264", /names an unknown kind, constructor\.$/ ],
    [ "an unknown target", "encoder libx264 darwin-arm64 solaris-sparc", /names an unknown target, solaris-sparc\.$/ ],
    [ "a comment after a name", "encoder libx264 # A comment.", /names an unknown target, #\.$/ ],
    [ "a line with no name", "encoder", /needs both a kind and a name\.$/ ]
  ]) {

    test("refuses " + name + " and says where it is", () => {

      assert.throws(() => parseCapabilities("# A comment.\nencoder aac\n" + line + "\n"), (error) => {

        assert.match(error.message, reason);
        assert.ok(error.message.startsWith("Line 3 of the capabilities file, \"" + line + "\", "));

        return true;
      });
    });
  }

  for(const [ name, text ] of [ [ "an empty file", "" ], [ "a file of comments alone", "# A comment.\n\n# Another.\n" ] ]) {

    test("refuses " + name, () => {

      assert.throws(() => parseCapabilities(text), { message: "The capabilities file names no capability." });
    });
  }

  test("a target needs the lines that name it and the lines that name none", () => {

    const entries = [

      { capability: "encoder a", targets: [] }, { capability: "encoder b", targets: ["linux-x86_64"] }, { capability: "encoder c", targets: ["darwin-arm64"] }
    ];

    assert.deepEqual(requiredCapabilities(entries, "linux-x86_64"), [ "encoder a", "encoder b" ]);
    assert.deepEqual(requiredCapabilities(entries, "windows-x86_64"), ["encoder a"]);
  });
});

describe("the capabilities a binary has", () => {

  const present = new Set([ "encoder aac", "encoder libx264", "filter scale" ]);

  test("pass when they include everything required", () => {

    assert.equal(compareCapabilities(present, [ "encoder libx264", "filter scale" ]).passed, true);
  });

  test("fail when any is missing, naming every one", () => {

    // The name of a filter we lack is one an encoder has, because a name counts only for its own kind.
    const outcome = compareCapabilities(present, [ "encoder libx265", "filter scale", "filter aac" ]);

    assert.equal(outcome.passed, false);
    assert.equal(outcome.message, "The capabilities check found these missing: encoder libx265, filter aac.");
  });

  test("are dumped with the libraries, sorted and without repeats", () => {

    assert.equal(formatDump([ "filter scale", "encoder aac", "encoder aac" ], [ "KERNEL32.dll", "ADVAPI32.dll", "KERNEL32.dll" ]),
      "encoder aac\nfilter scale\nlibrary ADVAPI32.dll\nlibrary KERNEL32.dll\n");
  });
});

describe("judgeFragmentedMp4", () => {

  const large = Buffer.concat([ box("mdat", "\0\0\0\0\0\0\0\x18", 1), Buffer.alloc(8) ]);

  for(const [ name, boxes, passed ] of [

    [ "a fragmented MP4", [ box("ftyp", "isom"), box("moov"), box("moof"), box("mdat", "media") ], true ],
    [ "a fragment after a box with a 64-bit size", [ box("ftyp", "isom"), large, box("moof") ], true ],
    [ "no output", [], false ],
    [ "output too short to hold a box", [Buffer.from("ftyp")], false ],
    [ "no ftyp box", [ box("moov"), box("moof") ], false ],
    [ "an ftyp box that isn't first", [ box("moov"), box("ftyp", "isom"), box("moof") ], false ],
    [ "no moof box", [ box("ftyp", "isom"), box("moov"), box("mdat", "media") ], false ],
    [ "a moof box inside another box", [ box("ftyp", "isom"), box("mdat", box("moof").toString("latin1")) ], false ],
    [ "a moof box within one that runs to the end", [ box("ftyp", "isom"), box("mdat", "", 0), box("moof") ], false ],
    [ "a moof box that only a size too small to be real leads to", [ box("ftyp", "isom"), box("mdat", "moof", 4) ], false ],
    [ "a last box cut short before its 64-bit size", [ box("ftyp", "isom"), box("moof"), box("mdat", "", 1) ], true ]
  ]) {

    test(name + (passed ? " passes" : " fails"), () => {

      assert.equal(judgeFragmentedMp4(Buffer.concat(boxes)).passed, passed);
    });
  }
});

describe("judgeBytes", () => {

  test("any output passes and none fails", () => {

    assert.deepEqual(judgeBytes(Buffer.from([0xff]), "audio"), { found: "wrote 1 byte of audio", passed: true });
    assert.equal(judgeBytes(Buffer.alloc(0), "audio").passed, false);
  });

  for(const [ name, length, found ] of [

    [ "a single byte", 1, "wrote 1 byte of the file it read" ],
    [ "several bytes", 3, "wrote 3 bytes of the file it read" ]
  ]) {

    test(name + " of something other than audio", () => {

      assert.deepEqual(judgeBytes(Buffer.alloc(length), "the file it read"), { found, passed: true });
    });
  }
});

describe("judgeFrames", () => {

  // A frame of 160 by 90 pixels at 12 bits each.
  const frame = 21600;

  for(const [ name, length, passed, found ] of [

    [ "no output", 0, false, "its output is empty" ],
    [ "part of a frame", frame - 1, false, "its output ends at byte 21599 of a 21600-byte frame" ],
    [ "one frame", frame, true, "wrote 1 frame of video" ],
    [ "several frames", frame * 3, true, "wrote 3 frames of video" ],
    [ "several frames and part of another", (frame * 3) + 1, false, "its output ends at byte 1 of a 21600-byte frame" ]
  ]) {

    test(name + (passed ? " passes" : " fails"), () => {

      assert.deepEqual(judgeFrames(Buffer.alloc(length)), { found, passed });
    });
  }
});

describe("judgeDatagrams", () => {

  const audio = { datagrams: [packet(110)], name: "audio", payloadType: 110 };

  // A sender report, which opens every RTP session. Its low seven bits read as 72.
  const report = packet(200);

  for(const [ name, datagrams, passed ] of [

    [ "the stream's own payload type", [ report, packet(99) ], true ],
    [ "the stream's own payload type in the last packet of a frame, which sets the high bit", [packet(0x80 | 99)], true ],
    [ "nothing", [], false ],
    [ "a report alone", [report], false ],
    [ "the other stream's payload type", [packet(110)], false ],
    [ "a packet with no second byte", [Buffer.from([0x80])], false ]
  ]) {

    test("a stream that received " + name + (passed ? " passes" : " fails"), () => {

      assert.equal(judgeDatagrams([ { datagrams, name: "video", payloadType: 99 }, audio ]).passed, passed);
      assert.equal(judgeDatagrams([ audio, { datagrams, name: "video", payloadType: 99 } ]).passed, passed);
    });
  }

  test("a failure names each stream that received nothing of its own, and only those", () => {

    const video = { datagrams: [ report, report ], name: "video", payloadType: 99 };

    assert.equal(judgeDatagrams([ video, audio ]).found, "none of the 2 packets that arrived for video carried video");
    assert.equal(judgeDatagrams([ video, { ...audio, datagrams: [] } ]).found,
      "none of the 2 packets that arrived for video carried video and no packet arrived for audio");
  });

  test("a failure speaks of a single packet as one", () => {

    const video = { datagrams: [report], name: "video", payloadType: 99 };

    assert.equal(judgeDatagrams([ video, audio ]).found, "the only packet that arrived for video did not carry video");
  });
});

describe("judgeOpusClock", () => {

  const right = "sent audio whose RTP clock moved by 320 at ";

  // A packet of the stream. A frame of 20 ms moves a clock that counts at 16 kHz by 320.
  const audio = (sequenceNumber, timestamp) => packet(110, { sequenceNumber, timestamp });

  // A sender report and a packet of the other stream. Each has the sequence number before the first one we use, where reading it as audio would show as a wrong step.
  const report = packet(200, { sequenceNumber: 6 });
  const video = packet(99, { sequenceNumber: 6 });

  for(const [ name, datagrams, passed, found ] of [

    [ "steps that are all right", [ audio(7, 1000), audio(8, 1320), audio(9, 1640) ], true, right + "each of the 2 steps we read" ],
    [ "right steps, with packets of other types among them", [ report, audio(7, 1000), video, audio(8, 1320) ], true, right + "the 1 step we read" ],
    [ "one wrong step", [ audio(7, 1000), audio(8, 1320), audio(9, 2280), audio(10, 2600) ], false,
      "its RTP clock moved by 960 from one packet to the next, and we expected 320" ],
    [ "a clock that stands still", [ audio(7, 1000), audio(8, 1000) ], false, "its RTP clock moved by 0 from one packet to the next, and we expected 320" ],
    [ "a sequence number that wraps", [ audio(65535, 1000), audio(0, 1320) ], true, right + "the 1 step we read" ],
    [ "a timestamp that wraps", [ audio(7, 4294967200), audio(8, 224) ], true, right + "the 1 step we read" ],
    [ "a lost packet between two right steps", [ audio(7, 1000), audio(8, 1320), audio(10, 1960), audio(11, 2280) ], true, right + "each of the 2 steps we read" ],
    [ "two packets in the wrong order", [ audio(8, 1320), audio(7, 1000) ], true, right + "the 1 step we read" ],
    [ "no packet", [], false, "no packet arrived for audio" ],
    [ "one packet", [audio(7, 1000)], false, "no packet of audio arrived along with the one that follows it" ],
    [ "a report alone", [report], false, "the only packet that arrived for audio did not carry audio" ],
    [ "the other stream's payload type", [ video, packet(99, { sequenceNumber: 7, timestamp: 320 }) ], false,
      "none of the 2 packets that arrived for audio carried audio" ],
    [ "a packet that ends inside its timestamp", [ audio(7, 1000), audio(8, 1320), audio(9, 1640).subarray(0, 7) ], false,
      "a packet of audio is too short to hold a timestamp" ]
  ]) {

    test("a stream with " + name + (passed ? " passes" : " fails"), () => {

      assert.deepEqual(judgeOpusClock({ datagrams, name: "audio", payloadType: 110 }), { found, passed });
    });
  }
});

describe("the command line", () => {

  test("makes relative paths absolute", () => {

    const options = parseArguments([ "--binary", "some/ffmpeg", "--dump", "list.txt", "--ffmpeg-version", "8.0", "--target", "linux-x86_64" ]);

    assert.deepEqual(options, { binary: resolve("some/ffmpeg"), dump: resolve("list.txt"), ffmpegVersion: "8.0", fileOnly: false, target: "linux-x86_64" });
    assert.ok(isAbsolute(options.binary) && isAbsolute(options.dump));
  });

  test("leaves out what wasn't asked for", () => {

    assert.deepEqual(parseArguments([ "--binary", "ffmpeg", "--target", "darwin-arm64" ]),
      { binary: resolve("ffmpeg"), dump: undefined, ffmpegVersion: undefined, fileOnly: false, target: "darwin-arm64" });
  });

  for(const [ name, args ] of [

    [ "no options", [] ],
    [ "an unknown option", [ "--binary", "ffmpeg", "--target", "linux-x86_64", "--verbose" ] ],
    [ "a stray word", [ "--binary", "ffmpeg", "--target", "linux-x86_64", "again" ] ],
    [ "no binary", [ "--target", "linux-x86_64" ] ],
    [ "no target", [ "--binary", "ffmpeg" ] ],
    [ "an option with its value missing", [ "--binary", "ffmpeg", "--target" ] ],
    [ "an option followed by another in place of its value", [ "--binary", "--target", "linux-x86_64" ] ],
    [ "an empty value", [ "--binary", "ffmpeg", "--target", "linux-x86_64", "--ffmpeg-version", "" ] ],
    [ "a list to write from the file alone", [ "--binary", "ffmpeg", "--target", "linux-x86_64", "--file-only", "--dump", "list.txt" ] ],
    [ "a version to read from the file alone", [ "--binary", "ffmpeg", "--target", "linux-x86_64", "--file-only", "--ffmpeg-version", "8.0" ] ],
    [ "an unknown target", [ "--binary", "ffmpeg", "--target", "linux-riscv64" ] ],
    [ "a target for Intel Macs", [ "--binary", "ffmpeg", "--target", "darwin-x86_64" ] ],
    [ "a target that is only a property every object has", [ "--binary", "ffmpeg", "--target", "constructor" ] ]
  ]) {

    test(name + " is a usage error", async () => {

      const { code, stderr, stdout } = await runScript(args);

      assert.equal(code, 2);
      assert.match(stderr, /^Usage: /m);
      assert.equal(stdout, "");
    });
  }

  for(const [ missing, args ] of [ [ "binary", [ "--target", "linux-x86_64" ] ], [ "target", [ "--binary", "ffmpeg" ] ] ]) {

    test("a missing --" + missing + " is named", () => {

      assert.throws(() => parseArguments(args), { message: "The option --" + missing + " is required." });
    });
  }

  test("a binary that isn't there is one failure", async () => {

    const { code, stdout } = await runScript([ "--binary", join(NO_SUCH_DIRECTORY, "ffmpeg"), "--target", "linux-x86_64" ]);

    assert.equal(code, 1);
    assert.match(stdout, /^FAIL There is no binary to check\. [^\n]*\n$/);
  });

  test("a binary that can't be started fails once more after the header checks, and nothing else runs", async () => {

    const directory = await mkdtemp(join(tmpdir(), "verify-ffmpeg-test-"));

    try {

      const binary = join(directory, "not-ffmpeg.exe");

      await writeFile(binary, "This is not a program.\n");

      const { code, stdout } = await runScript([ "--binary", binary, "--target", "linux-x86_64" ]);

      assert.equal(code, 1);
      assert.match(stdout, /^FAIL The target check [^\n]*\nFAIL The static check [^\n]*\nFAIL The binary could not be started, [^\n]*\n$/);
    } finally {

      await rm(directory, { force: true, maxRetries: 5, recursive: true });
    }
  });
});

describe("a whole run on the file alone", () => {

  const good = /^PASS The target check [^\n]*\nPASS The static check [^\n]*\nSKIP The binary was not run\. [^\n]*\n$/;

  // The option serves every target, and a file for Linux is here to show it. All we can see of a run is what it prints and how it ends.
  for(const [ name, target, bytes, code, expected ] of [

    [ "a good Windows file passes", "windows-x86_64", pe({ imports: [ "KERNEL32.dll", "api-ms-win-crt-heap-l1-1-0.dll" ] }), 0, good ],
    [ "a Windows file that needs a compiler's library fails", "windows-x86_64", pe({ imports: [ "KERNEL32.dll", "libc++.dll" ] }), 1,
      /^PASS The target check [^\n]*\nFAIL The static check [^\n]*libc\+\+\.dll\.\nSKIP The binary was not run\. [^\n]*\n$/ ],
    [ "a good Linux file passes", "linux-x86_64", elf(), 0, good ]
  ]) {

    test(name + ", and the run ends by saying what it left out", async () => {

      const directory = await mkdtemp(join(tmpdir(), "verify-ffmpeg-test-"));

      try {

        const binary = join(directory, "ffmpeg");

        await writeFile(binary, bytes);

        const run = await runScript([ "--binary", binary, "--target", target, "--file-only" ]);

        assert.equal(run.code, code);
        assert.match(run.stdout, expected);
      } finally {

        await rm(directory, { force: true, maxRetries: 5, recursive: true });
      }
    });
  }
});

describe("a whole run on a program that is not FFmpeg", () => {

  /* Node.js stands in for the binary. It is the one program that is there wherever these tests run, and it refuses FFmpeg's first option with an exit code of its own,
   * which has every check meet a run that failed. What the target and static checks make of it differs by machine, and we leave their verdicts alone.
   */
  const args = [ "--binary", process.execPath, "--target", "linux-x86_64" ];
  const refusal = /bad option: -hide_banner/;

  test("every check still runs, and says how it failed", async () => {

    const { code, stdout } = await runScript(args);
    const outcomes = readOutcomes(stdout);

    assert.equal(code, 1);
    assert.match(outcomes[0].line, /^(?:PASS|FAIL) The target check /);
    assert.match(outcomes[1].line, /^(?:PASS|FAIL) The static check /);
    assert.deepEqual(outcomes.slice(2).map(({ line }) => line), [

      "FAIL The version check failed because FFmpeg exited with code 9.",
      "FAIL The capabilities check failed because FFmpeg exited with code 9 when asked for -bsfs.",
      "FAIL The hardware-probe command failed because FFmpeg exited with code 9.",
      "FAIL The recording command failed because FFmpeg exited with code 9.",
      "FAIL The hevc-opus command failed because FFmpeg exited with code 9.",
      "FAIL The talkback-decode command did not run because it decodes the clip of the recording command, and that command failed.",
      "FAIL The srtp-live-view command failed because FFmpeg exited with code 9.",
      "FAIL The opus-clock command failed because FFmpeg exited with code 9.",
      "FAIL The h264-decode command did not run because it decodes the clip of the recording command, and that command failed.",
      "FAIL The hevc-decode command did not run because it decodes the clip of the hevc-opus command, and that command failed.",
      "FAIL The https-read command failed because FFmpeg exited with code 9."
    ]);

    // A command that ran shows what the program said about it, and one that did not has nothing to show.
    for(const { detail, line } of outcomes.slice(2)) {

      assert.equal(refusal.test(detail.join("\n")), !line.includes("did not run"), line);
    }
  });

  test("a temporary directory that can't be made is one failure, in place of the commands", async () => {

    const { code, stderr, stdout } = await runScript(args, { TEMP: NO_SUCH_DIRECTORY, TMP: NO_SUCH_DIRECTORY, TMPDIR: NO_SUCH_DIRECTORY });
    const outcomes = readOutcomes(stdout);

    assert.equal(code, 1);
    assert.equal(outcomes.length, 5);
    assert.match(outcomes[3].line, /^FAIL The capabilities check /);
    assert.match(outcomes[4].line, /^FAIL The commands did not run because the temporary directory they need could not be made\. ./);
    assert.deepEqual(outcomes[4].detail, []);
    assert.equal(stderr, "");
  });
});
