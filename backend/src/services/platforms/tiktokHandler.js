import fs from "fs";
import path from "path";
import axios from "axios";
import { execFile } from "child_process";
import {
  formatDuration,
  sanitizeMediaUrl,
  streamYtDlpDirect,
  streamYtDlpViaFfmpeg,
  streamFfmpegDirect,
  streamHttpUrlDirect,
  MP3_FFMPEG_ARGS,
} from "./baseHandler.js";

const TAG = "[TikTokHandler]";
const log = (...a) => console.log(TAG, ...a);
const warn = (...a) => console.warn(TAG, ...a);

function getOptionalTikTokCookiesPath() {
  const candidates = [
    path.resolve(process.cwd(), "tiktok_cookies.txt"),
    path.resolve(process.cwd(), "backend", "tiktok_cookies.txt"),
    path.resolve("/app", "tiktok_cookies.txt"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).size > 10) return c;
  }
  return null;
}

function cleanTikTokUrl(rawUrl) {
  const cleaned = sanitizeMediaUrl(rawUrl);
  try {
    const parsed = new URL(cleaned);
    for (const param of ["is_from_webapp", "sender_device", "web_id", "_t", "_r", "u_code", "checksum", "sec_uid"]) {
      parsed.searchParams.delete(param);
    }
    return parsed.toString();
  } catch (e) {
    return cleaned;
  }
}

function decodeHtmlEntities(str) {
  return (str || "")
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

async function fetchTikTokThumbnailSafe(cleanUrl) {
  try {
    const res = await axios.get(`https://www.tiktok.com/oembed?url=${encodeURIComponent(cleanUrl)}`, {
      headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0.0.0" },
      timeout: 3500,
    });
    return res.data?.thumbnail_url || "";
  } catch (e) {
    return "";
  }
}

async function inspectViaFxTikTok(cleanUrl) {
  const parsed = new URL(cleanUrl);
  const hostLower = parsed.hostname.toLowerCase();
  const tnktokHost = hostLower.startsWith("vt.")
    ? "vt.tnktok.com"
    : hostLower.startsWith("vm.")
      ? "vm.tnktok.com"
      : "tnktok.com";
  const tnktokUrl = `https://${tnktokHost}${parsed.pathname}`;

  const res = await axios.get(tnktokUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" },
    maxRedirects: 5,
    timeout: 12000,
  });

  const html = typeof res.data === "string" ? res.data : "";
  const videoMatch =
    html.match(/<meta\s+property="og:video(?::url)?"\s+content="([^"]+)"/i) ||
    html.match(/<meta\s+property="twitter:player:stream"\s+content="([^"]+)"/i);

  if (!videoMatch?.[1]) {
    throw new Error("fxTikTok did not return an og:video stream.");
  }

  const videoUrl = decodeHtmlEntities(videoMatch[1]);
  const titleMeta = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i)?.[1];
  const descMeta = html.match(/<meta\s+property="og:description"\s+content="([^"]+)"/i)?.[1];
  const imgMeta = html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i)?.[1];
  const heightMeta = html.match(/<meta\s+property="og:video:height"\s+content="(\d+)"/i)?.[1];

  const height = heightMeta ? parseInt(heightMeta, 10) : 1080;
  const thumbnail = imgMeta ? decodeHtmlEntities(imgMeta) : await fetchTikTokThumbnailSafe(cleanUrl);
  const uploader = titleMeta ? decodeHtmlEntities(titleMeta) : "TikTok Creator";
  const title = descMeta ? decodeHtmlEntities(descMeta).substring(0, 80) : `${uploader} - TikTok Video`;

  return {
    title: title || "TikTok Video",
    thumbnail,
    duration: 0,
    durationFormatted: "N/A",
    uploader,
    viewCount: 0,
    platform: "tiktok",
    originalUrl: cleanUrl,
    engine: `${tiktokHandler.engineName} (fxTikTok)`,
    processingMethod: tiktokHandler.processingMethod,
    formats: [
      {
        formatId: `ttdirect:${videoUrl}`,
        resolution: `${height >= 1080 ? "1080p" : `${height}p`} HD Video (No Watermark)`,
        ext: "mp4",
        hasAudio: true,
        filesizeMB: "8.0",
        filesizeApprox: "~8.0 MB",
        vcodec: "h264",
        isHd: height >= 720,
        is4k: height >= 2160,
        note: "Crystal-Clear No-Watermark TikTok Video with Original Audio",
        processingMethod: "Direct Progressive MP4 Stream",
      },
      {
        formatId: `ttaudio:${videoUrl}`,
        resolution: "MP3 Audio (320kbps)",
        ext: "mp3",
        hasAudio: true,
        filesizeMB: "2.5",
        filesizeApprox: "~2.5 MB",
        vcodec: "none",
        isHd: false,
        is4k: false,
        isAudioOnly: true,
        note: "High-Bitrate 320kbps Audio Track",
        processingMethod: "Direct LAME MP3 Extraction",
      },
    ],
  };
}

async function inspectViaTikWm(cleanUrl) {
  const res = await axios.post(
    "https://www.tikwm.com/api/",
    new URLSearchParams({ url: cleanUrl, hd: "1" }).toString(),
    {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      },
      timeout: 12000,
    }
  );

  const item = res.data?.data;
  if (!item || (!item.hdplay && !item.play)) {
    throw new Error(res.data?.msg || "TikWM did not return playable media.");
  }

  const hdUrl = item.hdplay || item.play;
  const sdUrl = item.play;
  const duration = item.duration || 0;
  const formats = [];

  if (hdUrl) {
    const mb = item.hd_size ? (item.hd_size / (1024 * 1024)).toFixed(1) : "8.5";
    formats.push({
      formatId: `ttdirect:${hdUrl}`,
      resolution: "1080p HD Video (No Watermark)",
      ext: "mp4",
      hasAudio: true,
      filesizeMB: mb,
      filesizeApprox: `~${mb} MB`,
      vcodec: "h264",
      isHd: true,
      is4k: false,
      note: "Full HD No-Watermark TikTok Video with Original Audio",
      processingMethod: "Direct Progressive MP4 Stream",
    });
  }

  if (sdUrl && sdUrl !== hdUrl) {
    const mb = item.size ? (item.size / (1024 * 1024)).toFixed(1) : "5.0";
    formats.push({
      formatId: `ttdirect:${sdUrl}`,
      resolution: "SD Video (No Watermark)",
      ext: "mp4",
      hasAudio: true,
      filesizeMB: mb,
      filesizeApprox: `~${mb} MB`,
      vcodec: "h264",
      isHd: false,
      is4k: false,
      note: "Standard Definition No-Watermark TikTok Video",
      processingMethod: "Direct Progressive MP4 Stream",
    });
  }

  const audioSrc = item.music || hdUrl;
  const audioMb = duration > 0 ? ((320 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "2.5";
  formats.push({
    formatId: `ttaudio:${audioSrc}`,
    resolution: "MP3 Audio (320kbps)",
    ext: "mp3",
    hasAudio: true,
    filesizeMB: audioMb,
    filesizeApprox: `~${audioMb} MB`,
    vcodec: "none",
    isHd: false,
    is4k: false,
    isAudioOnly: true,
    note: "High-Bitrate 320kbps Audio Track",
    processingMethod: "Direct LAME MP3 Extraction",
  });

  return {
    title: (item.title || "TikTok Video").substring(0, 80),
    thumbnail: item.cover || item.origin_cover || "",
    duration,
    durationFormatted: formatDuration(duration),
    uploader: item.author?.nickname || item.author?.unique_id || "TikTok Creator",
    viewCount: item.play_count || 0,
    platform: "tiktok",
    originalUrl: cleanUrl,
    engine: `${tiktokHandler.engineName} (TikWM)`,
    processingMethod: tiktokHandler.processingMethod,
    formats,
  };
}

/**
 * TikTok Modular Handler
 * Multi-strategy extraction: yt-dlp -> fxTikTok (tnktok.com) -> TikWM API
 */
export const tiktokHandler = {
  name: "TikTok",
  engineName: "TikTok Multi-Strategy Zero-Disk Engine",
  processingMethod: "Zero-Disk Direct Stream (No Watermark)",

  canHandle(url) {
    if (!url) return false;
    const lower = url.toLowerCase();
    return lower.includes("tiktok.com") || lower.includes("tnktok.com");
  },

  async inspect(rawUrl, ytdlpPath) {
    const cleanUrl = cleanTikTokUrl(rawUrl);
    const tiktokCookies = getOptionalTikTokCookiesPath();
    const tiktokProxy = (process.env.TIKTOK_PROXY_URL || process.env.YOUTUBE_PROXY_URL || "").trim();
    const errors = [];

    // Strategy 1: yt-dlp (direct extraction when not WAF-blocked)
    try {
      log(`▶ [1/3] Inspecting via yt-dlp: ${cleanUrl}`);
      const args = [
        "--js-runtimes", "node",
        "--dump-single-json",
        "--no-warnings",
        "--no-playlist",
        "--skip-download",
      ];
      if (tiktokCookies) args.push("--cookies", tiktokCookies);
      if (tiktokProxy) args.push("--proxy", tiktokProxy);
      args.push(cleanUrl);

      const stdout = await new Promise((resolve, reject) => {
        execFile(ytdlpPath, args, { maxBuffer: 1024 * 1024 * 30, timeout: 20000 }, (error, out, stderr) => {
          if (error) return reject(new Error(stderr || error.message));
          resolve(out);
        });
      });

      const info = JSON.parse(stdout);
      const duration = info.duration || 0;
      const formats = [
        {
          formatId: "best",
          resolution: "HD Video (Original Quality)",
          ext: "mp4",
          hasAudio: true,
          filesizeMB: duration > 0 ? ((1500 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "8.0",
          filesizeApprox: duration > 0 ? `~${((1500 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1)} MB` : "~8.0 MB",
          vcodec: "h264",
          isHd: true,
          is4k: false,
          note: "Crystal-Clear HD TikTok Video with Original Audio",
          processingMethod: "Direct Stream",
        },
        {
          formatId: "bestaudio/best",
          resolution: "MP3 Audio (320kbps)",
          ext: "mp3",
          hasAudio: true,
          filesizeMB: duration > 0 ? ((320 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "2.5",
          filesizeApprox: duration > 0 ? `~${((320 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1)} MB` : "~2.5 MB",
          vcodec: "none",
          isHd: false,
          is4k: false,
          isAudioOnly: true,
          note: "High-Bitrate 320kbps Audio Track",
          processingMethod: "Direct LAME MP3 Extraction",
        },
      ];

      return {
        title: info.title || info.description?.substring(0, 60) || "TikTok Video",
        thumbnail: info.thumbnail || "",
        duration,
        durationFormatted: formatDuration(duration),
        uploader: info.uploader || "TikTok Creator",
        viewCount: info.view_count || 0,
        platform: "tiktok",
        originalUrl: cleanUrl,
        engine: tiktokHandler.engineName,
        processingMethod: tiktokHandler.processingMethod,
        formats,
      };
    } catch (err1) {
      warn(`✗ [1/3] yt-dlp failed: ${err1.message.split("\n")[0]}`);
      errors.push(err1.message);
    }

    // Strategy 2: fxTikTok (tnktok.com) embed fallback (works reliably when TikTok WAF blocks yt-dlp)
    try {
      log(`▶ [2/3] Inspecting via fxTikTok fallback: ${cleanUrl}`);
      return await inspectViaFxTikTok(cleanUrl);
    } catch (err2) {
      warn(`✗ [2/3] fxTikTok failed: ${err2.message}`);
      errors.push(err2.message);
    }

    // Strategy 3: TikWM API fallback
    try {
      log(`▶ [3/3] Inspecting via TikWM fallback: ${cleanUrl}`);
      return await inspectViaTikWm(cleanUrl);
    } catch (err3) {
      warn(`✗ [3/3] TikWM failed: ${err3.message}`);
      errors.push(err3.message);
    }

    throw new Error(`Failed to inspect TikTok video: ${errors[0]?.split("\n")[0] || "Unknown error"}`);
  },

  startStream({ url, formatSelector, mediaType, ffmpegPath, ytdlpPath, res, onCompleted, onError }) {
    const cleanUrl = cleanTikTokUrl(url);
    const rawSelector = formatSelector || "";
    const isAudio = mediaType === "audio" || rawSelector.startsWith("ttaudio:");

    if (rawSelector.startsWith("ttdirect:") || rawSelector.startsWith("ttaudio:")) {
      const directUrl = rawSelector.replace(/^ttdirect:|^ttaudio:/, "");
      if (isAudio) {
        return streamFfmpegDirect({
          ffmpegPath,
          ffmpegArgs: ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5", "-i", directUrl, "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3", "pipe:1"],
          res,
          onCompleted,
          onError,
          label: "TikTokDirectAudio",
        });
      }
      return streamHttpUrlDirect({
        url: directUrl,
        headers: { "Referer": "https://www.tiktok.com/" },
        res,
        onCompleted,
        onError,
        label: "TikTokDirectVideo",
      });
    }

    const tiktokCookies = getOptionalTikTokCookiesPath();
    const tiktokProxy = (process.env.TIKTOK_PROXY_URL || process.env.YOUTUBE_PROXY_URL || "").trim();
    const commonArgs = ["--js-runtimes", "node"];
    if (tiktokCookies) commonArgs.push("--cookies", tiktokCookies);
    if (tiktokProxy) commonArgs.push("--proxy", tiktokProxy);

    if (isAudio) {
      return streamYtDlpViaFfmpeg({
        ytdlpPath,
        ytdlpArgs: [...commonArgs, "-f", "bestaudio/best", "-o", "-", cleanUrl],
        ffmpegPath,
        ffmpegArgs: MP3_FFMPEG_ARGS,
        res,
        onCompleted,
        onError,
        label: "TikTokAudio",
      });
    }

    const effectiveFormat = rawSelector || "best";
    return streamYtDlpDirect({
      ytdlpPath,
      ytdlpArgs: [...commonArgs, "-f", effectiveFormat, "-o", "-", cleanUrl],
      res,
      onCompleted,
      onError,
      label: "TikTokVideo",
    });
  },
};
