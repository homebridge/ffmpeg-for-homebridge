<div align="center">
<p>
  <a href="https://homebridge.io"><img src="https://raw.githubusercontent.com/homebridge/branding/latest/logos/homebridge-color-round-stylized.png" height="140"></a>
</p>

[![Build Status](https://img.shields.io/github/actions/workflow/status/homebridge/ffmpeg-for-homebridge/ci.yml?branch=latest&color=%23491F59&logo=github-actions&logoColor=%23FFFFFF&style=for-the-badge)](https://github.com/homebridge/ffmpeg-for-homebridge/actions/workflows/ci.yml)
[![Downloads](https://img.shields.io/npm/dt/ffmpeg-for-homebridge?color=%23491F59&logo=icloud&logoColor=%23FFFFFF&style=for-the-badge)](https://www.npmjs.com/package/ffmpeg-for-homebridge)
[![Version](https://img.shields.io/npm/v/ffmpeg-for-homebridge?color=%23491F59&label=FFmpeg%20for%20Homebridge&logoColor=%23FFFFFF&style=for-the-badge&logo=data:image/svg+xml;base64,PHN2ZyByb2xlPSJpbWciIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyIgdmlld0JveD0iMCAwIDI0IDI0Ij48cGF0aCBzdHlsZT0iZmlsbDojRkZGRkZGIiBkPSJNMjMuOTkzIDkuODE2TDEyIDIuNDczbC00LjEyIDIuNTI0VjIuNDczSDQuMTI0djQuODE5TC4wMDQgOS44MTZsMS45NjEgMy4yMDIgMi4xNi0xLjMxNXY5LjgyNmgxNS43NDl2LTkuODI2bDIuMTU5IDEuMzE1IDEuOTYtMy4yMDIiLz48L3N2Zz4K)](https://www.npmjs.com/package/ffmpeg-for-homebridge)
[![Homebridge Discord](https://img.shields.io/discord/432663330281226270?color=%23491F59&label=Discord&logo=discord&logoColor=%23FFFFFF&style=for-the-badge)](https://discord.gg/QXqfHEW)

# FFmpeg for Homebridge
</div>

ffmpeg-for-homebridge provides prebuilt, static FFmpeg binaries for a range of platforms and architectures and is purpose-built for [Homebridge](https://homebridge.io). Think of it as a reliable FFmpeg you can bundle with your plugins to get predictable behavior across environments without asking users to install anything extra.

This isn't a kitchen-sink FFmpeg build. Instead, it focuses on the essentials Homebridge camera plugins actually need: SRTP, AAC-ELD, Opus, H.264, and HEVC, along with a few other critical pieces of plumbing. That lets you spend your time building great HomeKit experiences rather than wrangling dependencies. We also provide pragmatic hardware acceleration support where it can be compiled in statically (V4L2M2M on Linux, VideoToolbox on macOS, and Quick Sync along with the AMD and NVIDIA encoders on Windows). If you need broader or more advanced hardware acceleration, or the full spectrum of FFmpeg libraries and experimental options, a rich FFmpeg distribution like [Jellyfin's FFmpeg distribution](https://repo.jellyfin.org/?path=/ffmpeg) will serve you better. If you're aiming for a solid, cross-platform baseline that *just works* with HomeKit, this package is for you.

Specifically, on Linux, macOS, and Windows, we provide:

* AAC-ELD encoding and decoding support using `libfdk-aac`.
* Opus and Speex audio support using `libopus` and `libspeex`.
* H.264 encoding support using `libx264`, and HEVC encoding support using `libx265`.
* AV1 decoding support using `dav1d`.
* Support for `rtsps://` and `https://` sources.
* Hardware-accelerated encoding support on Apple Silicon using `videotoolbox`.
* Hardware-accelerated encoding support on Raspberry Pi 4 using `h264_v4l2m2m`.
* Hardware-accelerated encoding support on Windows using Intel Quick Sync (`h264_qsv` and `hevc_qsv`), with the AMD and NVIDIA encoders included.

FFmpeg's own encoders, decoders, muxers, and filters are there too, with few exceptions, unless they need a library that isn't in the build. That leaves out filters like `drawtext` and `subtitles`.

## Supported Platforms
| OS                                  | Supported Architectures        |
|-------------------------------------|--------------------------------|
| Linux                               | x86_64, aarch64                |
| macOS 26.0 (Tahoe) or newer         | arm64 (Apple Silicon)          |
| Raspberry Pi 4 (64-bit system)      | aarch64                        |
| Windows 10 or newer                 | x86_64                         |

> [!IMPORTANT]
> * **Intel Quick Sync Video is only supported on Windows. If you need QSV or other GPU acceleration capabilities on Linux, we recommend looking at the [Jellyfin FFmpeg distribution](https://repo.jellyfin.org/?path=/ffmpeg) for distribution-specific releases.**
> * **Raspberry Pi 5 is currently unsupported. There are multiple known issues with FFmpeg and Raspberry Pi 5 that will hopefully be addressed by the respective teams in the future.**
> * Plugins such as `libalsa` that require dynamic runtime loading are incompatible with static builds of FFmpeg and will not be supported.
> * There is no build for FreeBSD, Intel Macs, or 32-bit ARM Linux...you'll need to install FFmpeg yourself there. On an Apple Silicon Mac, use the arm64 build of Node.js. A Raspberry Pi on the 32-bit Raspberry Pi OS counts as 32-bit ARM, even with a 64-bit kernel, because the package goes by the Node.js you run.

## Upgrading to 3.0

Fair warning: 3.0 is a major release, and it has breaking changes.

* **You need Node.js 24.24 or later.**
* **There are no builds for FreeBSD, Intel Macs, or 32-bit ARM Linux anymore.** You'll need to install FFmpeg yourself on those. That includes a Raspberry Pi on the 32-bit Raspberry Pi OS...move to the 64-bit one to keep a bundled FFmpeg.
* **Still need one of those platforms?** [Version 2.2.3](https://github.com/homebridge/ffmpeg-for-homebridge/releases/tag/v2.2.3) is the last release with builds for them, and it runs on Node.js 22 or later. Those platforms are no longer supported, but a plugin can stay on 2.2.3, and its files are still there for a manual install.
* **FFmpeg checks TLS certificates by default.** A camera or controller with a self-signed certificate on `rtsps://` or `https://` is refused unless your plugin passes `-tls_verify 0`. There's more on that [below](#cameras-with-self-signed-certificates).
* **The builds hold only the libraries HomeKit camera plugins use.** Gone are the software encoders for AV1, VP8, VP9, Theora, MP3, AMR, and WebP, along with Xvid and libvorbis. FFmpeg's own decoders for all of them stay, as do its own MPEG-4 and Vorbis encoders. Also gone are the `srt://` protocol and the `vidstabdetect`, `vidstabtransform`, `zscale`, and `lv2` filters.
* **The Windows build holds the same libraries as every other platform,** along with Quick Sync, NVIDIA, and AMD hardware encoding. Gone are Vulkan video, encrypted RTMP, burning subtitles into video, DASH and IMF input, DeckLink, and AviSynth. It uses Windows' own TLS, and NVIDIA hardware encoding needs driver 570.0 or later.
* **A few platform pieces are gone too:** the AMD encoders on Intel Linux, and the `yadif_videotoolbox` filter on macOS.

The [release notes](https://github.com/homebridge/ffmpeg-for-homebridge/releases) have the full list.

## Manual Installation

#### x64 or arm64 Linux:

```
sudo curl -Lf# https://github.com/homebridge/ffmpeg-for-homebridge/releases/latest/download/ffmpeg-alpine-$(uname -m).tar.gz | sudo tar xzf - -C / --no-same-owner
```

#### Apple Silicon macOS:

```
sudo curl -Lf# https://github.com/homebridge/ffmpeg-for-homebridge/releases/latest/download/ffmpeg-darwin-arm64.tar.gz | sudo tar xzfm - -C / --no-same-owner
```

#### Windows:

Download the `ffmpeg.exe` file from the [releases page](https://github.com/homebridge/ffmpeg-for-homebridge/releases/latest).

## What's in the Build

On Linux, macOS, and Windows, the current version is based on FFmpeg 9 and built with the following libraries:

| Library | What It's For                                                   | Platforms             |
|---------|-----------------------------------------------------------------|-----------------------|
| dav1d   | AV1 decoding                                                    | Linux, macOS, Windows |
| fdk-aac | AAC-ELD encoding and decoding                                   | Linux, macOS, Windows |
| libvpl  | Intel Quick Sync                                                | Windows               |
| OpenSSL | `rtsps://` and `https://` sources (Windows has its own support) | Linux, macOS          |
| Opus    | Opus encoding and decoding                                      | Linux, macOS, Windows |
| Speex   | Speex encoding, which some cameras use for two-way audio        | Linux, macOS, Windows |
| x264    | H.264 encoding                                                  | Linux, macOS, Windows |
| x265    | HEVC encoding                                                   | Linux, macOS, Windows |
| zlib    | Compression, such as in PNG images                              | Linux, macOS, Windows |

[`builder/versions`](builder/versions) has each input's exact version and checksum, and [`builder/build-ffmpeg`](builder/build-ffmpeg) has the configure options.

We also change FFmpeg's own source, in [`builder/ffmpeg.patch`](builder/ffmpeg.patch), to give [Opus for HomeKit](#sending-opus-to-homekit) the RTP clock HomeKit expects.

## Issues

Issues related to Homebridge or any Homebridge-related camera plugins should be raised on the corresponding project page, Discord, or community support forums.

Issues strictly related to the compatibility or installation of the resulting binary may be raised [here](https://github.com/homebridge/ffmpeg-for-homebridge/issues).

## Homebridge Plugin Development

> [!TIP]
> **This section is intended for Homebridge plugin developers. If you want to just install one of the prebuilt FFmpeg builds, see the instructions above.**

You can optionally include this package as a dependency in your Homebridge camera plugins. This package will automatically download and install the correct FFmpeg binary to your user's Homebridge installation when they install your plugin, as long as they are on one of the supported platforms listed above. The package needs Node.js 24.24 or later.

```
npm install --save ffmpeg-for-homebridge
```

```ts
// .js
var pathToFfmpeg = require("ffmpeg-for-homebridge");

// .ts
import pathToFfmpeg from "ffmpeg-for-homebridge";

// fallback to system FFmpeg (replace this with your own ffmpeg spawn command)
child_process.spawn(pathToFfmpeg ?? "ffmpeg", []);
```

If a supported version of FFmpeg is unavailable for the user's platform, or this package failed to download the FFmpeg binary, the package will return `undefined`. You should check for this and try and use FFmpeg from the user's `PATH` instead.

#### Cameras with self-signed certificates:

FFmpeg checks the certificate of every `rtsps://` and `https://` source, and refuses one it can't trace to a certificate authority. Many cameras and controllers sign their own. For those, pass this ahead of the input:

```
-tls_verify 0
```

The connection is still encrypted. Our FFmpeg 8 builds take the option too, which means your plugin can pass it to either.

#### Sending Opus to HomeKit:

HomeKit expects an Opus stream's RTP clock to count at the sample rate it asked for. FFmpeg counts it at 48000. Our binaries take an option on an RTP output to set it:

```
-opus_clock_rate <rate>
```

* The rate is one that Opus codes at: 8000, 12000, 16000, 24000, or 48000. Leave the option out, and the clock counts at 48000.
* The option sets the clock whatever rate the audio is coded at.
* To tell whether a binary has the option, run `ffmpeg -hide_banner -h muxer=rtp` and look for `opus_clock_rate` in what it lists.
* An FFmpeg from the user's own system may not have the option, and then refuses a command that names it. Keep that in mind if your plugin falls back to one.

## Credits

* Linux build image: [pypa/manylinux](https://github.com/pypa/manylinux)
* Windows build image: [mstorsjo/llvm-mingw](https://github.com/mstorsjo/llvm-mingw)
