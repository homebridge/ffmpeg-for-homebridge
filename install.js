#!/usr/bin/env node

/* Copyright(C) 2019-2027, The Homebridge Team. All rights reserved.
 *
 * install.js: Install platform-specific versions of FFmpeg that has been statically built.
 */
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const https = require("node:https");
const { URL } = require("node:url");
const child_process = require("node:child_process");
const zlib = require("node:zlib");
const { pipeline } = require("node:stream");

// Retry a failed download up to this many times before giving up (3 total attempts: initial + 2 retries).
const DOWNLOAD_RETRY_ATTEMPTS = 2;

// Maximum HTTP redirects to follow before treating it as an error. Prevents infinite redirect loops while allowing CDN redirects.
const MAX_REDIRECTS = 5;

// Network timeout in milliseconds. Connections that don't respond within this time will be aborted.
const REQUEST_TIMEOUT_MS = 30000;

// Minimum macOS version we support. The value is a Darwin kernel version, not the user-visible macOS number...kernel 25 corresponds to macOS 26 (Tahoe).
// That release is also stated in builder/build-ffmpeg, in builder/verify-ffmpeg.mjs, in the build workflow, and in the README...they all describe the same release and
// change together.
const MACOS_MINIMUM_SUPPORTED_VERSION = 25;
const MACOS_MINIMUM_SUPPORTED_RELEASE = "Tahoe";

// File system constants.
const CACHE_DIR_NAME = ".build";
const TEMP_DOWNLOAD_FILENAME = ".download";
const FFMPEG_BINARY_NAME_UNIX = "ffmpeg";
const FFMPEG_BINARY_NAME_WINDOWS = "ffmpeg.exe";

// Where FFmpeg lives inside the tar.gz archives.
const FFMPEG_ARCHIVE_PATH = "usr/local/bin/ffmpeg";

// A tar archive is a series of 512-byte blocks: a header block describing each entry, followed by the entry's contents padded out to a whole number of blocks.
const TAR_BLOCK_SIZE = 512;

// Where the header fields we read sit within a header block, as the tar format defines them. Text fields are NUL-terminated and numeric fields are octal text.
const TAR_HEADER_MAGIC = Object.freeze({ length: 5, offset: 257 });
const TAR_HEADER_NAME = Object.freeze({ length: 100, offset: 0 });
const TAR_HEADER_SIZE = Object.freeze({ length: 12, offset: 124 });
const TAR_HEADER_TYPE_OFFSET = 156;

// Every header in our archives carries this marker, which lets us tell a tar archive from anything else that happens to decompress cleanly.
const TAR_MAGIC = "ustar";

// The header type value that marks a regular file: the character "0".
const TAR_TYPE_REGULAR_FILE = 0x30;

// How much of the archive we read and decompress at a time. Larger buffers mean fewer passes through the decompressor and fewer, larger writes to disk, which makes
// extraction markedly faster than Node's default buffer sizes do.
const EXTRACT_BUFFER_SIZE = 256 * 1024;

const EXECUTABLE_PERMISSIONS = 0o755;
const HTTP_STATUS_OK = 200;
const GITHUB_RELEASE_BASE_URL = "https://github.com/homebridge/ffmpeg-for-homebridge/releases/download/";
const CONSOLE_COLOR_CYAN = "\x1b[36m";
const CONSOLE_COLOR_RESET = "\x1b[0m";

/**
 * Retrieves the target FFmpeg release version from the npm package version. This ensures we download the binary that matches the npm package being installed.
 *
 * @returns {string} The release version string prefixed with 'v'.
 */
function targetFfmpegRelease() {

  return "v" + process.env.npm_package_version;
}

/**
 * Returns the absolute path to the cache directory where downloaded FFmpeg binaries are stored.
 *
 * @returns {string} The absolute path to the cache directory.
 */
function ffmpegCache() {

  return path.join(__dirname, CACHE_DIR_NAME);
}

/**
 * Determines the appropriate FFmpeg binary filename to download based on the current operating system and CPU architecture.
 *
 * @returns {string|null} The filename to download, or null if the platform is not supported.
 */
function getDownloadFileName() {

  switch(os.platform()) {

    case "darwin":

      switch(process.arch) {

        case "arm64":

          return "ffmpeg-darwin-arm64.tar.gz";

        default:

          return null;
      }

    case "linux":

      // We use Alpine Linux builds for their strong static-build compatibility.
      switch(process.arch) {

        case "x64":

          return "ffmpeg-alpine-x86_64.tar.gz";

        case "arm64":

          return "ffmpeg-alpine-aarch64.tar.gz";

        default:

          return null;
      }

    case "win32":

      // The platform name "win32" is used for all Windows systems regardless of architecture...a historical anachronism.
      if(process.arch === "x64") {

        return FFMPEG_BINARY_NAME_WINDOWS;
      }

      return null;

    default:

      return null;
  }
}

/**
 * Performs a single download attempt for the FFmpeg binary. Handles the HTTP request, follows redirects, streams to disk, and provides progress feedback.
 *
 * @param {string} downloadUrl - The complete URL to download the FFmpeg binary from.
 * @param {string} tempFile - The temporary file path to write the download to.
 * @param {string} ffmpegDownloadPath - The final destination path for the downloaded file.
 * @param {number} redirectCount - The number of redirects followed so far.
 * @returns {Promise<void>} Resolves when the download completes successfully, rejects on error.
 */
function performDownload(downloadUrl, tempFile, ffmpegDownloadPath, redirectCount = 0) {

  // We use a manual promise so we can provide progress tracking, efficient streaming to disk, and custom redirect/timeout handling.
  return new Promise((resolve, reject) => {

    const urlParts = new URL(downloadUrl);

    const options = {

      headers: { "User-Agent": "ffmpeg-for-homebridge-installer" },
      hostname: urlParts.hostname,
      method: "GET",
      path: urlParts.pathname + urlParts.search,
      timeout: REQUEST_TIMEOUT_MS
    };

    const file = fs.createWriteStream(tempFile);

    // Prevents double-cleanup when multiple error events fire for the same failure, and tells the finish listener below that the file was closed early.
    let cleaned = false;

    const cleanup = () => {

      if(!cleaned) {

        cleaned = true;
        file.close();

        // A removal that fails must not throw. We're always inside an event listener here, where nothing catches what is thrown...it would end the installer with an
        // error and fail the install. A file that stays behind does no harm, because the next attempt writes over it.
        try {

          if(fs.existsSync(tempFile)) {

            fs.unlinkSync(tempFile);
          }
        } catch(error) {

          console.log("File system error: ", error);
        }
      }
    };

    const request = https.get(options, (response) => {

      // GitHub redirects to CDN servers, so we follow 3xx responses to the actual download location.
      if((response.statusCode >= 300) && (response.statusCode < 400) && response.headers.location) {

        // We end the redirect's request here, because its answer holds nothing else we need. Left open, its timeout keeps running, which would end this attempt while
        // the download is still arriving on another connection.
        request.destroy();

        if(redirectCount >= MAX_REDIRECTS) {

          cleanup();
          reject(new Error("Too many redirects (maximum " + MAX_REDIRECTS + ")."));

          return;
        }

        // Using cleanup() rather than manual close/unlink ensures the cleaned flag is set, preventing late error events on the abandoned request from attempting a
        // second cleanup.
        cleanup();

        // Resolve both absolute and relative redirect URLs. An address that can't be resolved fails this attempt...we're inside an event listener here, where nothing
        // catches what is thrown.
        let redirectUrl;

        try {

          redirectUrl = new URL(response.headers.location, downloadUrl).toString();
        } catch(error) {

          reject(error);

          return;
        }

        performDownload(redirectUrl, tempFile, ffmpegDownloadPath, redirectCount + 1).then(resolve).catch(reject);

        return;
      }

      if(response.statusCode !== HTTP_STATUS_OK) {

        // We end this request too, for the same reason...its timeout would otherwise fire during a later attempt.
        request.destroy();
        cleanup();
        reject(new Error("HTTP " + response.statusCode + " response received."));

        return;
      }

      // A running percentage needs a terminal, where each figure overwrites the last. A log keeps every write...there we stay quiet until the download ends. It also
      // needs the server to tell us the size of the file.
      const totalBytes = parseInt(response.headers["content-length"], 10);
      const showProgress = (process.stdout.isTTY === true) && (totalBytes > 0);
      let downloadedBytes = 0;
      let shownPercent = -1;

      response.on("data", (chunk) => {

        downloadedBytes += chunk.length;

        const percent = Math.round((downloadedBytes / totalBytes) * 100);

        // We write only when the whole percentage moves, and not for every piece of the file that arrives.
        if(showProgress && (percent !== shownPercent)) {

          shownPercent = percent;
          process.stdout.write("\r" + percent.toString() + "%.");
        }
      });

      response.on("error", (error) => {

        console.log("Response stream error: ", error);
        cleanup();
        reject(error);
      });

      // The finish event fires after all piped data has been flushed to disk. It also fires when cleanup closes the file of a download that was cut off, and what is on
      // disk then must never pass for a finished one.
      file.on("finish", () => {

        if(cleaned) {

          return;
        }

        // In a terminal this finishes the line the percentage is on. Anywhere else it is a line of its own.
        console.log(showProgress ? " - Download complete." : "Download complete.");

        // A rename that fails must not throw any more than a removal may. It fails this attempt, as every other error here does.
        try {

          fs.renameSync(tempFile, ffmpegDownloadPath);
          resolve();
        } catch(error) {

          console.log("File system error: ", error);
          cleanup();
          reject(error);
        }
      });

      // Pipe directly to the file stream to avoid buffering the entire binary in memory.
      response.pipe(file);
    });

    // We listen for file errors out here, and not once the server has answered, because opening the file can fail before any answer arrives. An error that nothing
    // listens for ends the installer and fails the install. This one listener hears the file from the moment it exists until it's closed.
    file.on("error", (error) => {

      console.log("File system error: ", error);
      request.destroy();
      cleanup();
      reject(error);
    });

    request.on("error", (error) => {

      console.log("Network error: ", error);
      cleanup();
      reject(error);
    });

    // Abort if the server doesn't respond within our timeout period to avoid hanging indefinitely.
    request.on("timeout", () => {

      console.log("Request timed out.");
      request.destroy();
      cleanup();
      reject(new Error("Request timed out after " + (REQUEST_TIMEOUT_MS / 1000) + " seconds."));
    });
  });
}

/**
 * Downloads the FFmpeg binary from GitHub releases with automatic retry logic.
 *
 * @param {string} downloadUrl - The complete URL to download the FFmpeg binary from.
 * @param {string} ffmpegDownloadPath - The local file path where the downloaded file should be saved.
 * @param {number} retries - The number of retry attempts remaining if the download fails.
 * @returns {Promise<void>} Resolves when the download completes successfully.
 */
async function downloadFfmpeg(downloadUrl, ffmpegDownloadPath, retries = DOWNLOAD_RETRY_ATTEMPTS) {

  // Download to a temp file first to avoid leaving partial files if the download is interrupted.
  const tempFile = path.resolve(ffmpegCache(), TEMP_DOWNLOAD_FILENAME);

  console.log("Downloading FFmpeg from: " + downloadUrl);

  let attemptNumber = 0;

  while(attemptNumber <= retries) {

    try {

      await performDownload(downloadUrl, tempFile, ffmpegDownloadPath);

      return;
    } catch(error) {

      attemptNumber++;

      if(attemptNumber <= retries) {

        console.log("Download failed on attempt " + attemptNumber + ". Retrying...");
      } else {

        throw new Error("Failed to download after " + (retries + 1) + " attempts. Last error: " + error.message);
      }
    }
  }
}

/**
 * Reads a text field from a tar header block.
 *
 * @param {Buffer} header - The header block to read from.
 * @param {{ length: number, offset: number }} field - Where the field sits within the block.
 * @returns {string} The field's contents, up to its NUL terminator when it has one.
 */
function tarField(header, { length, offset }) {

  const field = header.subarray(offset, offset + length);
  const end = field.indexOf(0);

  return field.toString("latin1", 0, (end === -1) ? length : end);
}

/**
 * Extracts the FFmpeg binary from one of our tar.gz archives using Node's own gzip support, streaming it to disk so memory use stays flat no matter how large the
 * binary is. We understand only as much of the tar format as our archives use: we look for the one file we package and write it where the caller asks...nothing in
 * the archive ever decides where a file lands.
 *
 * @param {string} archivePath - The tar.gz archive to read.
 * @param {string} outputPath - The file path to write the FFmpeg binary to.
 * @returns {Promise<void>} Resolves once the binary has been written in full. Rejects if the archive is corrupt, cut short, or does not contain FFmpeg.
 */
async function extractFfmpeg(archivePath, outputPath) {

  const archive = fs.createReadStream(archivePath, { highWaterMark: EXTRACT_BUFFER_SIZE });
  const gunzip = zlib.createGunzip({ chunkSize: EXTRACT_BUFFER_SIZE });
  const header = Buffer.alloc(TAR_BLOCK_SIZE);

  let ended = false;
  let entryRemaining = 0;
  let fileRemaining = 0;
  let headerLength = 0;
  let output;

  // We have pipeline tie the streams together, which tears them all down when any one fails, and we read the result by iterating over it ourselves. An error raised
  // while iterating then reaches our caller as itself...were pipeline to run the iteration, it could report the teardown that follows in the error's place. We
  // ignore pipeline's completion callback because anything it alone would report comes after the contents have been read and verified.
  pipeline(archive, gunzip, () => {});

  try {

    for await(let chunk of gunzip) {

      // Once we reach the end of the archive only padding follows. We still read it rather than stopping...that lets the gzip stream run to its end and verify its
      // checksum over everything we extracted.
      while(!ended && chunk.length) {

        // We're inside an entry...write its contents if it's FFmpeg, and move past it and its padding either way.
        if(entryRemaining) {

          const consumed = Math.min(entryRemaining, chunk.length);
          const written = Math.min(fileRemaining, consumed);

          if(written) {

            await output.writeFile(chunk.subarray(0, written));
            fileRemaining -= written;
          }

          entryRemaining -= consumed;
          chunk = chunk.subarray(consumed);

          continue;
        }

        // We're between entries...gather the next header block, which can arrive split across chunks.
        const copied = chunk.copy(header, headerLength, 0, TAR_BLOCK_SIZE - headerLength);

        headerLength += copied;
        chunk = chunk.subarray(copied);

        if(headerLength < TAR_BLOCK_SIZE) {

          continue;
        }

        headerLength = 0;

        // A block of zeros marks the end of the archive.
        if(header.every((byte) => byte === 0)) {

          ended = true;

          continue;
        }

        if(tarField(header, TAR_HEADER_MAGIC) !== TAR_MAGIC) {

          throw new Error("The download is not a valid tar archive.");
        }

        const size = parseInt(tarField(header, TAR_HEADER_SIZE), 8);

        entryRemaining = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;

        // Our archives name their entries relative to the current directory...we set aside a leading "./" before comparing.
        if(!output && (header[TAR_HEADER_TYPE_OFFSET] === TAR_TYPE_REGULAR_FILE) && (tarField(header, TAR_HEADER_NAME).replace(/^\.\//, "") === FFMPEG_ARCHIVE_PATH)) {

          fileRemaining = size;
          output = await fs.promises.open(outputPath, "w");
        }
      }
    }
  } finally {

    await output?.close();
  }

  if(!output || fileRemaining) {

    throw new Error("The archive does not contain a complete copy of FFmpeg.");
  }
}

/**
 * Verifies that the downloaded FFmpeg binary is functional by running a lightweight command. Prevents installing a corrupted or incompatible binary.
 *
 * @param {string} ffmpegTempPath - The path to the FFmpeg binary to test.
 * @returns {boolean} True if the binary executes successfully, false otherwise.
 */
function binaryOk(ffmpegTempPath) {

  try {

    // The -buildconf flag outputs build configuration without processing media...a quick, side-effect-free validation. We use execFileSync so the binary path is
    // passed directly to the OS without shell interpretation.
    child_process.execFileSync(ffmpegTempPath, ["-buildconf"]);

    return true;
  } catch(e) {

    return false;
  }
}

/**
 * Displays a fallback message when FFmpeg installation fails, letting users know the plugin installed but FFmpeg may need manual setup.
 *
 * @returns {void}
 */
function displayErrorMessage() {

  console.log("\n" + CONSOLE_COLOR_CYAN + "The Homebridge plugin has been installed, however you may need to install FFmpeg separately." + CONSOLE_COLOR_RESET + "\n");
}

/**
 * Handles a graceful installation failure. Logs the reason, displays the fallback message, optionally cleans up a file, and exits with code 0 so the Homebridge
 * installation can continue without FFmpeg.
 *
 * @param {string} message - The error message explaining what went wrong.
 * @param {string} [cleanupPath] - Optional file path to delete before exiting.
 * @returns {never}
 */
function failGracefully(message, cleanupPath) {

  console.error(message);
  displayErrorMessage();

  if(cleanupPath && fs.existsSync(cleanupPath)) {

    fs.unlinkSync(cleanupPath);
  }

  process.exit(0);
}

/**
 * Main installation function that orchestrates the FFmpeg download and setup process: platform detection, downloading, extraction, validation, and final placement.
 *
 * @returns {Promise<void>} Resolves when installation completes successfully.
 */
async function install() {

  // The recursive option makes mkdirSync safe to call more than once...it's a no-op when the directory already exists.
  fs.mkdirSync(ffmpegCache(), { recursive: true });

  const platform = os.platform();
  const isWindows = platform === "win32";
  const binaryName = isWindows ? FFMPEG_BINARY_NAME_WINDOWS : FFMPEG_BINARY_NAME_UNIX;

  // We look for this platform's binary before we look at the macOS release. A Mac whose processor we don't build for is then told that its processor is the
  // reason...a newer macOS would not bring it a binary.
  const ffmpegDownloadFileName = getDownloadFileName();

  if(!ffmpegDownloadFileName) {

    failGracefully("ffmpeg-for-homebridge: " + platform + " " + process.arch + " is not supported, you will need to install a working version of FFmpeg manually.");
  }

  // We build the Mac binary for the minimum release named above and later ones, and check it on that release...a Mac on an older release needs an FFmpeg of its own.
  if((platform === "darwin") && (parseInt(os.release().split(".")[0]) < MACOS_MINIMUM_SUPPORTED_VERSION)) {

    failGracefully("ffmpeg-for-homebridge: macOS versions older than " + MACOS_MINIMUM_SUPPORTED_RELEASE +
      " are not supported, you will need to install a working version of FFmpeg manually.");
  }

  // The version is included in the cache filename to support multiple versions being cached simultaneously.
  const ffmpegDownloadPath = path.resolve(ffmpegCache(), targetFfmpegRelease() + "-" + ffmpegDownloadFileName);
  const downloadUrl = GITHUB_RELEASE_BASE_URL + targetFfmpegRelease() + "/" + ffmpegDownloadFileName;

  if(!fs.existsSync(ffmpegDownloadPath)) {

    await downloadFfmpeg(downloadUrl, ffmpegDownloadPath);
  }

  const ffmpegTempPath = path.resolve(ffmpegCache(), binaryName);
  const ffmpegTargetPath = path.resolve(__dirname, binaryName);

  // Windows downloads are standalone executables...no extraction needed. Unix downloads are tar.gz archives that we extract the FFmpeg binary from.
  if(!isWindows) {

    try {

      await extractFfmpeg(ffmpegDownloadPath, ffmpegTempPath);
    } catch(e) {

      console.error(e);

      // Discard whatever was extracted, and delete the cached archive since it's likely corrupted, forcing a fresh download on the next attempt.
      fs.rmSync(ffmpegTempPath, { force: true });
      failGracefully("An error occurred while extracting the downloaded FFmpeg binary.", ffmpegDownloadPath);
    }

    fs.chmodSync(ffmpegTempPath, EXECUTABLE_PERMISSIONS);
  } else {

    // Copy rather than move so the cached download survives validation failure, matching Unix behavior where extraction reads the archive without removing it.
    fs.copyFileSync(ffmpegDownloadPath, ffmpegTempPath);
  }

  if(!binaryOk(ffmpegTempPath)) {

    // Delete the cached archive to force a fresh download on the next attempt.
    fs.unlinkSync(ffmpegDownloadPath);

    failGracefully("The downloaded FFmpeg binary failed validation.", ffmpegTempPath);
  }

  fs.renameSync(ffmpegTempPath, ffmpegTargetPath);

  console.log(CONSOLE_COLOR_CYAN + "\nFFmpeg has been downloaded to " + ffmpegTargetPath + "." + CONSOLE_COLOR_RESET);

  // Explicitly exit to prevent lingering HTTPS handles from keeping the event loop alive.
  process.exit(0);
}

/**
 * Entry point that initiates installation and handles top-level errors.
 *
 * @returns {Promise<void>} Resolves when the bootstrap process completes.
 */
async function bootstrap() {

  console.log("Retrieving FFmpeg from ffmpeg-for-homebridge release: " + targetFfmpegRelease() + ".");

  try {

    await install();
  } catch(e) {

    // Permission issues commonly happen when installing global npm packages without --unsafe-perm.
    if(e && e.code && (e.code === "EACCES")) {

      console.log("Unable to download FFmpeg.");
      console.log("If you are installing this plugin as a global module (-g), make sure you add the --unsafe-perm flag to the install command.");
    }

    displayErrorMessage();

    // setTimeout ensures all console output is flushed before the process exits.
    setTimeout(() => process.exit(0));
  }
}

bootstrap();
