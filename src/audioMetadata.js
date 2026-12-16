import { fetchDriveAudioRange } from "./driveApi.js";
import { isIOS } from "./utils.js";

function readSynchsafeInt(bytes, offset) {
  return (
    ((bytes[offset] & 0x7f) << 21) |
    ((bytes[offset + 1] & 0x7f) << 14) |
    ((bytes[offset + 2] & 0x7f) << 7) |
    (bytes[offset + 3] & 0x7f)
  );
}

function decodeId3Text(bytes, start, length) {
  if (length <= 1) return "";
  const encoding = bytes[start];
  const slice = bytes.subarray(start + 1, start + length);
  try {
    let decoderName = "iso-8859-1";
    if (encoding === 1) decoderName = "utf-16";
    else if (encoding === 2) decoderName = "utf-16be";
    else if (encoding === 3) decoderName = "utf-8";
    const text = new TextDecoder(decoderName).decode(slice);
    return text.replace(/\0+$/g, "").trim();
  } catch {
    return new TextDecoder("utf-8").decode(slice).replace(/\0+$/g, "").trim();
  }
}

function parseId3v2(bytes) {
  const result = { headerSize: 0, title: "", artist: "", album: "" };
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) {
    return result;
  }
  const major = bytes[3];
  const flags = bytes[5];
  const tagSize = readSynchsafeInt(bytes, 6);
  result.headerSize = 10 + tagSize + ((flags & 0x10) ? 10 : 0);

  let pos = 10;
  if (flags & 0x40 && pos + 4 <= bytes.length) {
    // Extended header
    const extSize = major === 4 ? readSynchsafeInt(bytes, pos) : new DataView(bytes.buffer, bytes.byteOffset + pos, 4).getUint32(0);
    pos += extSize;
  }

  const limit = Math.min(bytes.length, 10 + tagSize);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  while (pos + 10 <= limit) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    if (!/^[A-Z0-9]{4}$/.test(id)) break;
    const frameSize = major === 4 ? readSynchsafeInt(bytes, pos + 4) : view.getUint32(pos + 4);
    pos += 10;
    if (frameSize <= 0 || pos + frameSize > limit) break;

    if (id === "TIT2") result.title = decodeId3Text(bytes, pos, frameSize);
    else if (id === "TPE1") result.artist = decodeId3Text(bytes, pos, frameSize);
    else if (id === "TALB") result.album = decodeId3Text(bytes, pos, frameSize);

    pos += frameSize;
  }
  return result;
}

function parseMp3Duration(bytes, startOffset, totalFileSize) {
  const BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
  const BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
  const SAMPLE_RATES_V1 = [44100, 48000, 32000];
  const SAMPLE_RATES_V2 = [22050, 24000, 16000];
  const SAMPLE_RATES_V25 = [11025, 12000, 8000];

  for (let i = Math.max(0, startOffset); i < bytes.length - 4; i++) {
    if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) continue;

    const versionBits = (bytes[i + 1] >> 3) & 0x03;
    const layerBits = (bytes[i + 1] >> 1) & 0x03;
    const bitrateIdx = (bytes[i + 2] >> 4) & 0x0f;
    const srIdx = (bytes[i + 2] >> 2) & 0x03;
    const channelMode = (bytes[i + 3] >> 6) & 0x03;

    if (versionBits === 1 || layerBits !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) {
      continue;
    }

    const isV1 = versionBits === 3;
    const sampleRate = isV1
      ? SAMPLE_RATES_V1[srIdx]
      : versionBits === 2
        ? SAMPLE_RATES_V2[srIdx]
        : SAMPLE_RATES_V25[srIdx];
    const bitrateKbps = isV1 ? BITRATES_V1_L3[bitrateIdx] : BITRATES_V2_L3[bitrateIdx];
    const samplesPerFrame = isV1 ? 1152 : 576;

    // Check Xing / Info VBR header
    const sideInfoSize = isV1 ? (channelMode === 3 ? 17 : 32) : (channelMode === 3 ? 9 : 17);
    const xingOffset = i + 4 + sideInfoSize;
    if (xingOffset + 12 <= bytes.length) {
      const tag = String.fromCharCode(
        bytes[xingOffset],
        bytes[xingOffset + 1],
        bytes[xingOffset + 2],
        bytes[xingOffset + 3]
      );
      if (tag === "Xing" || tag === "Info") {
        const view = new DataView(bytes.buffer, bytes.byteOffset + xingOffset, 12);
        const flags = view.getUint32(4);
        if (flags & 0x01) {
          const totalFrames = view.getUint32(8);
          if (totalFrames > 0) {
            return (totalFrames * samplesPerFrame) / sampleRate;
          }
        }
      }
    }

    // Check VBRI header
    const vbriOffset = i + 4 + 32;
    if (vbriOffset + 18 <= bytes.length) {
      const tag = String.fromCharCode(
        bytes[vbriOffset],
        bytes[vbriOffset + 1],
        bytes[vbriOffset + 2],
        bytes[vbriOffset + 3]
      );
      if (tag === "VBRI") {
        const view = new DataView(bytes.buffer, bytes.byteOffset + vbriOffset, 18);
        const totalFrames = view.getUint32(14);
        if (totalFrames > 0) {
          return (totalFrames * samplesPerFrame) / sampleRate;
        }
      }
    }

    if (totalFileSize > startOffset && bitrateKbps > 0) {
      const audioBytes = Math.max(0, totalFileSize - startOffset);
      return (audioBytes * 8) / (bitrateKbps * 1000);
    }
  }
  return null;
}

function parseWavDuration(bytes) {
  if (
    bytes.length < 44 ||
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "RIFF" ||
    String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) !== "WAVE"
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 12;
  let byteRate = 0;
  let dataSize = 0;
  while (pos + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]);
    const chunkSize = view.getUint32(pos + 4, true);
    if (id === "fmt " && pos + 8 + 16 <= bytes.length) {
      byteRate = view.getUint32(pos + 8 + 8, true);
    } else if (id === "data") {
      dataSize = chunkSize;
      break;
    }
    pos += 8 + chunkSize + (chunkSize % 2);
  }
  if (byteRate > 0 && dataSize > 0) {
    return dataSize / byteRate;
  }
  return null;
}

function parseFlacDuration(bytes) {
  if (
    bytes.length < 42 ||
    String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== "fLaC"
  ) {
    return null;
  }
  const blockType = bytes[4] & 0x7f;
  if (blockType !== 0) return null;
  // STREAMINFO starts at offset 8 (34 bytes)
  const s = 8;
  const sampleRate = (bytes[s + 10] << 12) | (bytes[s + 11] << 4) | ((bytes[s + 12] & 0xf0) >> 4);
  const totalSamplesHigh = bytes[s + 13] & 0x0f;
  const view = new DataView(bytes.buffer, bytes.byteOffset + s + 14, 4);
  const totalSamplesLow = view.getUint32(0);
  const totalSamples = totalSamplesHigh * 4294967296 + totalSamplesLow;
  if (sampleRate > 0 && totalSamples > 0) {
    return totalSamples / sampleRate;
  }
  return null;
}

function parseMp4Duration(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i <= bytes.length - 32; i++) {
    if (bytes[i] === 0x6d && bytes[i + 1] === 0x76 && bytes[i + 2] === 0x68 && bytes[i + 3] === 0x64) {
      // 'mvhd' box: size at i-4, version at i+4
      const version = bytes[i + 4];
      if (version === 0 && i + 24 <= bytes.length) {
        const timescale = view.getUint32(i + 16);
        const duration = view.getUint32(i + 20);
        if (timescale > 0 && duration > 0) return duration / timescale;
      } else if (version === 1 && i + 36 <= bytes.length) {
        const timescale = view.getUint32(i + 24);
        const durHigh = view.getUint32(i + 28);
        const durLow = view.getUint32(i + 32);
        const duration = durHigh * 4294967296 + durLow;
        if (timescale > 0 && duration > 0) return duration / timescale;
      }
    }
  }
  return null;
}

function probeDurationWithAudioElement(fileId, modifiedTime) {
  return new Promise((resolve) => {
    if (!navigator.serviceWorker?.controller || isIOS()) {
      resolve(null);
      return;
    }
    const audio = new Audio();
    audio.preload = "metadata";
    const timer = setTimeout(() => {
      audio.src = "";
      resolve(null);
    }, 9000);

    audio.addEventListener(
      "loadedmetadata",
      () => {
        clearTimeout(timer);
        const d = Number.isFinite(audio.duration) ? audio.duration : null;
        audio.src = "";
        resolve(d);
      },
      { once: true }
    );
    audio.addEventListener(
      "error",
      () => {
        clearTimeout(timer);
        audio.src = "";
        resolve(null);
      },
      { once: true }
    );

    const rev = encodeURIComponent(modifiedTime || String(Date.now()));
    audio.src = `./drive-stream/${encodeURIComponent(fileId)}?rev=${rev}`;
  });
}

export async function extractAudioMetadata(track) {
  const fileSize = Number(track.size || 0);
  const { buffer } = await fetchDriveAudioRange(track.fileId, 0, 131071);
  const bytes = new Uint8Array(buffer);

  const id3 = parseId3v2(bytes);
  let duration = null;
  const lowerName = (track.fileName || "").toLowerCase();

  if (lowerName.endsWith(".wav") || String.fromCharCode(...bytes.slice(0, 4)) === "RIFF") {
    duration = parseWavDuration(bytes);
  } else if (lowerName.endsWith(".flac") || String.fromCharCode(...bytes.slice(0, 4)) === "fLaC") {
    duration = parseFlacDuration(bytes);
  } else if (
    lowerName.endsWith(".m4a") ||
    lowerName.endsWith(".mp4") ||
    lowerName.endsWith(".aac") ||
    String.fromCharCode(...bytes.slice(4, 8)) === "ftyp"
  ) {
    duration = parseMp4Duration(bytes);
    if (!duration && fileSize > 131072) {
      // Some M4A files place the moov/mvhd atom at the end of the file
      const tailStart = Math.max(0, fileSize - 131072);
      const tail = await fetchDriveAudioRange(track.fileId, tailStart, fileSize - 1);
      duration = parseMp4Duration(new Uint8Array(tail.buffer));
    }
  } else {
    duration = parseMp3Duration(bytes, id3.headerSize, fileSize);
  }

  if (duration === null) {
    duration = await probeDurationWithAudioElement(track.fileId, track.modifiedTime);
  }

  return {
    duration: duration && Number.isFinite(duration) && duration > 0 ? duration : null,
    title: id3.title || "",
    artist: id3.artist || "",
    album: id3.album || ""
  };
}
