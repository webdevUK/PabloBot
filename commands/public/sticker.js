import dotenv from "dotenv";
dotenv.config({ override: true });

import { downloadMediaMessage } from "baileys";
import WSF from "wa-sticker-formatter";
import memoryManager from "../../utils/memory.js";
import { getMediaFlags } from "../../utils/mediaFlags.js";

import ffmpeg from "fluent-ffmpeg";
import { promisify } from "util";
import { execFile } from "child_process";
import { getMemberData } from "../../db/members.js";
import { writeFile, readFile } from "fs/promises";
import fs from "fs";

const execFileAsync = promisify(execFile);

let ffmpegPath1 = process.env.FFMPEG_PATH;

if (!ffmpegPath1) {
  try {
    const { default: ffmpegStatic } = await import("ffmpeg-static");
    const { existsSync } = await import("fs");
    ffmpegPath1 = ffmpegStatic && existsSync(ffmpegStatic) ? ffmpegStatic : "ffmpeg";
  } catch {
    ffmpegPath1 = "ffmpeg";
  }
}

ffmpeg.setFfmpegPath(ffmpegPath1);

const ffprobePath1 = ffmpegPath1.endsWith("ffmpeg")
  ? ffmpegPath1.replace(/ffmpeg$/, "ffprobe")
  : "ffprobe";

const MAX_SIZE_BYTES = 1000 * 1024; // 1000 KB hard target
const MAX_VIDEO_DURATION_SEC = 30;
const FINAL_CLIP_SECONDS = 10;

async function getVideoDurationSec(filePath) {
  try {
    const { stdout } = await execFileAsync(ffprobePath1, [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      filePath,
    ]);
    const dur = parseFloat(String(stdout).trim());
    return Number.isFinite(dur) && dur > 0 ? dur : null;
  } catch {
    return null;
  }
}

function sliceHalfVideo(inputPath, halfDurationSec, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(inputPath)
      .inputOptions(["-ss", "0", "-t", String(halfDurationSec)])
      .outputOptions(["-c", "copy", "-avoid_negative_ts", "make_zero"])
      .on("end", resolve)
      .on("error", reject)
      .save(outputPath);
  });
}

const handler = async (sock, msg, from, args, msgInfoObj) => {
  const getRandom = (ext = "") => memoryManager.generateTempFileName(ext);
  const { senderJid, type, content, sendMessageWTyping, evv, extendedMessageOriginal } = msgInfoObj;
  const memberData = await getMemberData(senderJid);

  if (msg.message?.extendedTextMessage && extendedMessageOriginal?.quotedMessage) {
    msg.message = extendedMessageOriginal.quotedMessage;
  }

  const { isMedia, isTaggedImage, isTaggedVideo } = getMediaFlags(type, content);

  const savedStealText = memberData ? memberData.customStealText : null;
  let packName = savedStealText || "eva";
  let authorName = savedStealText ? undefined : "jacktheboss220";

  const lowerArgs = args.map((a) => a.toLowerCase());
  const isKeep = lowerArgs.some((a) => ["keep", "full", "nocrop"].includes(a));
  const isPackIncluded = lowerArgs.includes("pack");
  const isAuthorIncluded = lowerArgs.includes("author");

  if (!lowerArgs.includes("nometadata") && typeof evv === "string") {
    if (isPackIncluded && evv.includes("pack")) {
      packName = evv.split("pack")[1].split("author")[0].trim() || packName;
    }
    if (isAuthorIncluded && evv.includes("author")) {
      authorName = evv.split("author")[1].split("pack")[0].trim() || authorName;
    }
  }

  // Default square crop expressions
  let cropXExpr = `(iw-min(iw,ih))/2`;
  let cropYExpr = `(ih-min(iw,ih))/2`;

  const directions = ["left", "l", "right", "r", "up", "u", "down", "d"];
  let dirFound = null;
  let dirIndex = -1;

  for (let i = 0; i < lowerArgs.length; i++) {
    if (directions.includes(lowerArgs[i])) {
      dirFound = lowerArgs[i];
      dirIndex = i;
      break;
    }
  }

  if (dirFound) {
    let percent = 100;
    if (args[dirIndex + 1] && /^\d{1,3}$/.test(args[dirIndex + 1])) {
      percent = Math.min(100, Math.max(0, parseInt(args[dirIndex + 1], 10)));
    }
    const p = percent / 100;

    if (dirFound === "left" || dirFound === "l") {
      cropXExpr = `((iw-min(iw,ih))/2) * (1 - ${p})`;
    } else if (dirFound === "right" || dirFound === "r") {
      cropXExpr = `((iw-min(iw,ih))/2) * (1 + ${p})`;
    } else if (dirFound === "up" || dirFound === "u") {
      cropYExpr = `((ih-min(iw,ih))/2) * (1 - ${p})`;
    } else if (dirFound === "down" || dirFound === "d") {
      cropYExpr = `((ih-min(iw,ih))/2) * (1 + ${p})`;
    }
  }

  const isGif = type === "imageMessage" && msg.message?.imageMessage?.mimetype === "image/gif";
  const isVideoType = type === "videoMessage" || isTaggedVideo || isGif;

  const media = isVideoType ? getRandom(".mp4") : getRandom(".png");
  let preSlicedMedia = null;

  if (isMedia || isTaggedImage || isTaggedVideo) {
    try {
      const buffer = await downloadMediaMessage(msg, "buffer", {});
      if (!buffer || buffer.length === 0) {
        return sendMessageWTyping(
          from,
          { text: "❌ Failed to download media. Please try again." },
          { quoted: msg }
        );
      }

      await writeFile(media, buffer);

      if (!fs.existsSync(media)) {
        return sendMessageWTyping(
          from,
          { text: "❌ Failed to save media file. Please try again." },
          { quoted: msg }
        );
      }

      let sourceForSticker = media;

      if (isVideoType) {
        const duration = await getVideoDurationSec(media);
        if (duration !== null && duration > MAX_VIDEO_DURATION_SEC) {
          memoryManager.safeUnlink(media);
          return sendMessageWTyping(
            from,
            {
              text: `❌ Video is too long (${duration.toFixed(1)}s). Only clips up to ${MAX_VIDEO_DURATION_SEC}s are supported.`,
            },
            { quoted: msg }
          );
        }

        // Pre-slice 20–30s clips in half first to speed up encoding
        if (duration !== null && duration >= 20 && duration <= MAX_VIDEO_DURATION_SEC) {
          preSlicedMedia = getRandom(".mp4");
          const halfSec = Number((duration / 2).toFixed(2));
          try {
            await sliceHalfVideo(media, halfSec, preSlicedMedia);
            sourceForSticker = preSlicedMedia;
          } catch {
            memoryManager.safeUnlink(preSlicedMedia);
            preSlicedMedia = null;
            sourceForSticker = media;
          }
        }
      }

      await buildSticker(sourceForSticker);
    } catch (error) {
      memoryManager.safeUnlink(media);
      if (preSlicedMedia) memoryManager.safeUnlink(preSlicedMedia);
      console.error("[STICKER ERR]", error);

      if (error?.output?.statusCode === 400 || error?.message?.includes("No valid media URL")) {
        return sendMessageWTyping(
          from,
          {
            text: "❌ Can't download quoted media — WhatsApp strips download info from replies.\n\n*Fix:* Send the image/GIF/video *directly* with *-s* as caption instead of replying.",
          },
          { quoted: msg }
        );
      }
      return sendMessageWTyping(
        from,
        { text: "❌ Failed to process media. Please try again." },
        { quoted: msg }
      );
    } finally {
      memoryManager.safeUnlink(media);
      if (preSlicedMedia) memoryManager.safeUnlink(preSlicedMedia);
    }
  } else {
    sendMessageWTyping(from, { text: `❌ *Reply to an image or video*` }, { quoted: msg });
  }

  async function buildSticker(inputSource) {
    const ran = getRandom(".webp");

    // Static images start at high quality (95) so under-1000KB images pass in 1 shot without losing clarity
    const settings = {
      width: 512,
      height: 512,
      fps: 15,
      quality: isVideoType ? 75 : 95,
    };

    const maxAttempts = 8;
    let attempts = 0;

    try {
      while (attempts < maxAttempts) {
        await processFFmpeg(inputSource, ran, settings, isVideoType);
        const stats = fs.statSync(ran);

        if (stats.size <= MAX_SIZE_BYTES) {
          break;
        }

        attempts++;
        console.log(
          `[STICKER] Size ${Math.round(stats.size / 1024)}KB exceeds 1000KB. Compression pass ${attempts}...`
        );

        if (settings.quality > 40) {
          settings.quality = Math.max(40, settings.quality - 15);
        } else if (isVideoType && settings.fps > 12) {
          settings.fps = Math.max(12, settings.fps - 3);
        } else if (settings.width > 500) {
          settings.width = 500;
          settings.height = 500;
        } else if (settings.width > 450) {
          settings.width = 450;
          settings.height = 450;
        } else {
          console.log("[STICKER] Reached minimum limits (fps>=12, size>=450). Sending best fit.");
          break;
        }
      }

      let stickerBuffer;
      if (isVideoType) {
        stickerBuffer = await readFile(ran);
      } else {
        try {
          stickerBuffer = await WSF.setMetadata(packName, authorName, ran);
        } catch {
          stickerBuffer = await readFile(ran);
        }
      }

      await sendMessageWTyping(from, { sticker: Buffer.from(stickerBuffer) }, { quoted: msg });
    } catch (err) {
      console.error("[STICKER SEND ERR]", err);
      throw err;
    } finally {
      memoryManager.safeUnlink(ran);
    }
  }

  function processFFmpeg(inputPath, outputPath, set, isVid) {
    return new Promise((resolve, reject) => {
      const baseFilter = isKeep
        ? `scale=${set.width}:${set.height}:force_original_aspect_ratio=decrease,pad=${set.width}:${set.height}:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=rgba`
        : `crop=w='min(iw,ih)':h='min(iw,ih)':x='${cropXExpr}':y='${cropYExpr}',scale=${set.width}:${set.height}`;

      const vf = isVid ? `${baseFilter},fps=${set.fps}` : baseFilter;
      const cmd = ffmpeg(inputPath);

      if (isVid) {
        cmd.inputOptions([
          "-ss",
          "00:00:00.0",
          "-t",
          `00:00:${String(FINAL_CLIP_SECONDS).padStart(2, "0")}.0`,
        ]);
      }

      const outOpts = [
        "-vcodec", "libwebp",
        "-lossless", "0",
        "-compression_level", "6",
        "-q:v", `${set.quality}`,
        "-loop", "0",
        "-preset", "default",
        "-an",
      ];

      if (isVid) {
        outOpts.push("-fps_mode", "passthrough");
      }

      cmd
        .videoFilters(vf)
        .outputOptions(outOpts)
        .toFormat("webp")
        .on("end", resolve)
        .on("error", reject)
        .save(outputPath);
    });
  }
};

export default () => ({
  cmd: ["sticker", "s"],
  desc: "Turn an image or video (up to 30s) into a sticker. Crops square by default or use 'keep' for full frame.",
  usage:
    "sticker | s [keep] [pack <packname>] [author <authorname>] [left/right/up/down] [0-100] [nometadata]",
  handler,
});
