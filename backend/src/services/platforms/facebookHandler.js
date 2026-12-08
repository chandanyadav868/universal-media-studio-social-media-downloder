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

const TAG = "[FacebookHandler]";
const log = (...a) => console.log(TAG, ...a);
const warn = (...a) => console.warn(TAG, ...a);

const CHROME_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "none",
  "Sec-Fetch-User": "?1",
  "Upgrade-Insecure-Requests": "1",
};

function getOptionalFbCookiesPath() {
  const candidates = [
    path.resolve(process.cwd(), "fb_cookies.txt"),
    path.resolve(process.cwd(), "backend", "fb_cookies.txt"),
    path.resolve("/app", "fb_cookies.txt"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).size > 10) return c;
  }
  return null;
}

function unescapeFbUrl(raw) {
  return (raw || "")
    .replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/\\u0025/gi, "%")
    .replace(/&amp;/g, "&")
    .trim();
}

function cleanFacebookShareUrl(rawUrl) {
  const cleaned = sanitizeMediaUrl(rawUrl);
  try {
    const parsed = new URL(cleaned);
    parsed.searchParams.delete("rdid");
    parsed.searchParams.delete("share_url");
    return parsed.toString();
  } catch (e) {
    return cleaned;
  }
}

async function resolveFacebookVideoUrl(rawUrl) {
  const clean = cleanFacebookShareUrl(rawUrl);
  if (!/\/share\/|fb\.watch/i.test(clean)) return clean;

  try {
    const res = await axios.get(clean, {
      headers: CHROME_HEADERS,
      maxRedirects: 6,
      timeout: 12000,
    });
    const finalUrl = res.request?.res?.responseUrl || clean;
    return cleanFacebookShareUrl(finalUrl);
  } catch (e) {
    warn(`Share link resolve failed: ${e.message}`);
    return clean;
  }
}

async function inspectViaFacebookEmbedAndHtml(resolvedUrl) {
  const targets = [
    `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(resolvedUrl)}&show_text=false`,
    resolvedUrl,
  ];

  let hdUrl = null;
  let sdUrl = null;
  let thumbnail = "";
  let title = "";
  let duration = 0;

  for (const target of targets) {
    try {
      const res = await axios.get(target, { headers: CHROME_HEADERS, timeout: 12000, maxRedirects: 5 });
      const html = typeof res.data === "string" ? res.data : "";
      if (!html) continue;

      if (!title) {
        const t = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i) || html.match(/<title>([^<]+)<\/title>/i);
        if (t?.[1] && !/facebook|log in/i.test(t[1])) title = unescapeFbUrl(t[1]);
      }
      if (!thumbnail) {
        const th = html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i) ||
          html.match(/"preferred_thumbnail":\{"image":\{"uri":"([^"]+)"/);
        if (th?.[1]) thumbnail = unescapeFbUrl(th[1]);
      }
      if (!duration) {
        const dur = html.match(/"playable_duration_in_ms":(\d+)/) || html.match(/"duration_s":(\d+)/);
        if (dur?.[1]) {
          const val = parseInt(dur[1], 10);
          duration = html.includes("playable_duration_in_ms") ? Math.round(val / 1000) : val;
        }
      }

      // 1. Named HD/SD JSON fields
      const hdMatch = html.match(/"(?:browser_native_hd_url|playable_url_quality_hd)"\s*:\s*"(https:[^"]+)"/);
      const sdMatch = html.match(/"(?:browser_native_sd_url|playable_url)"\s*:\s*"(https:[^"]+)"/);
      if (hdMatch?.[1] && !hdUrl) hdUrl = unescapeFbUrl(hdMatch[1]);
      if (sdMatch?.[1] && !sdUrl) sdUrl = unescapeFbUrl(sdMatch[1]);

      // 2. Progressive fbcdn MP4 URLs inside embed/plugin HTML
      const allMp4s = [...html.matchAll(/"(https:[^"]*fbcdn\.net[^"]*\.mp4[^"]*)"/g)]
        .map((m) => unescapeFbUrl(m[1]))
        .filter((u) => !u.includes("static.xx.fbcdn.net") && !u.includes("/rsrc.php"));

      for (const mp4 of allMp4s) {
        if (/1080p|720p|hd|dash_h264/i.test(mp4) && !hdUrl) {
          hdUrl = mp4;
        } else if (/sve_sd|360p|480p|sd/i.test(mp4) && !sdUrl) {
          sdUrl = mp4;
        } else if (!hdUrl) {
          hdUrl = mp4;
        }
      }

      if (hdUrl || sdUrl) break;
    } catch (e) {
      warn(`Embed/HTML fetch failed for ${target}: ${e.message}`);
    }
  }

  if (!hdUrl && !sdUrl) {
    throw new Error("No video found in Facebook embed or page HTML (post may be private or require login).");
  }

  const formats = [];
  if (hdUrl) {
    const mb = duration > 0 ? ((1400 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "9.0";
    formats.push({
      formatId: `fbdirect:${hdUrl}`,
      resolution: "HD Video (720p/1080p)",
      ext: "mp4",
      hasAudio: true,
      filesizeMB: mb,
      filesizeApprox: `~${mb} MB`,
      vcodec: "h264",
      isHd: true,
      is4k: false,
      note: "Crystal-Clear HD Video with Audio (Universal MP4)",
      processingMethod: "Direct Progressive MP4 Stream",
    });
  }
  if (sdUrl && sdUrl !== hdUrl) {
    const mb = duration > 0 ? ((700 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "4.5";
    formats.push({
      formatId: `fbdirect:${sdUrl}`,
      resolution: "SD Video (480p/360p)",
      ext: "mp4",
      hasAudio: true,
      filesizeMB: mb,
      filesizeApprox: `~${mb} MB`,
      vcodec: "h264",
      isHd: false,
      is4k: false,
      note: "Standard Definition Progressive MP4 with Audio",
      processingMethod: "Direct Progressive MP4 Stream",
    });
  }

  const audioSrc = hdUrl || sdUrl;
  const audioMb = duration > 0 ? ((320 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "3.5";
  formats.push({
    formatId: `fbaudio:${audioSrc}`,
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
    title: title || "Facebook Video",
    thumbnail,
    duration,
    durationFormatted: formatDuration(duration),
    uploader: "Facebook Creator",
    viewCount: 0,
    platform: "facebook",
    originalUrl: resolvedUrl,
    engine: `${facebookHandler.engineName} (Embed Resolver)`,
    processingMethod: facebookHandler.processingMethod,
    formats,
  };
}

/**
 * Facebook Modular Handler
 * Resolves /share/v/... links, runs yt-dlp, and falls back to Facebook's video plugin embed extractor.
 */
export const facebookHandler = {
  name: "Facebook",
  engineName: "Facebook Multi-Strategy Progressive Engine",
  processingMethod: "Zero-Disk Direct HD/SD Progressive MP4",

  canHandle(url) {
    if (!url) return false;
    const lower = url.toLowerCase();
    return lower.includes("facebook.com") || lower.includes("fb.watch") || lower.includes("fb.com");
  },

  async inspect(rawUrl, ytdlpPath) {
    const resolvedUrl = await resolveFacebookVideoUrl(rawUrl);
    const fbCookies = getOptionalFbCookiesPath();
    const errors = [];

    // Strategy 1: yt-dlp on resolved canonical URL
    try {
      log(`▶ [1/2] Inspecting via yt-dlp: ${resolvedUrl}`);
      const args = [
        "--js-runtimes", "node",
        "--dump-single-json",
        "--no-warnings",
        "--no-playlist",
        "--skip-download",
      ];
      if (fbCookies) args.push("--cookies", fbCookies);
      args.push(resolvedUrl);

      const stdout = await new Promise((resolve, reject) => {
        execFile(ytdlpPath, args, { maxBuffer: 1024 * 1024 * 30, timeout: 25000 }, (error, out, stderr) => {
          if (error) return reject(new Error(stderr || error.message));
          resolve(out);
        });
      });

      const info = JSON.parse(stdout);
      const duration = info.duration || 0;
      const rawFormats = info.formats || [];
      const formats = [];

      const fbHd = rawFormats.find((f) => f.format_id === "hd" || (f.height && f.height >= 720));
      const fbSd = rawFormats.find((f) => f.format_id === "sd" || (f.height && f.height < 720));

      if (fbHd) {
        formats.push({
          formatId: "hd",
          resolution: "HD Video (720p/1080p)",
          ext: "mp4",
          hasAudio: true,
          filesizeMB: duration > 0 ? ((1400 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "9.0",
          filesizeApprox: duration > 0 ? `~${((1400 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1)} MB` : "~9.0 MB",
          vcodec: "h264",
          isHd: true,
          is4k: false,
          note: "Crystal-Clear HD Video with Audio (Universal MP4)",
          processingMethod: "Direct Progressive MP4 Stream",
        });
      }

      if (fbSd || formats.length === 0) {
        formats.push({
          formatId: "sd",
          resolution: "SD Video (480p/360p)",
          ext: "mp4",
          hasAudio: true,
          filesizeMB: duration > 0 ? ((700 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "4.5",
          filesizeApprox: duration > 0 ? `~${((700 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1)} MB` : "~4.5 MB",
          vcodec: "h264",
          isHd: false,
          is4k: false,
          note: "Standard Definition Progressive MP4 with Audio",
          processingMethod: "Direct Progressive MP4 Stream",
        });
      }

      formats.push({
        formatId: "bestaudio/best",
        resolution: "MP3 Audio (320kbps)",
        ext: "mp3",
        hasAudio: true,
        filesizeMB: duration > 0 ? ((320 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "3.5",
        filesizeApprox: duration > 0 ? `~${((320 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1)} MB` : "~3.5 MB",
        vcodec: "none",
        isHd: false,
        is4k: false,
        isAudioOnly: true,
        note: "High-Bitrate 320kbps Audio Track",
        processingMethod: "Direct LAME MP3 Extraction",
      });

      return {
        title: info.title || "Facebook Video",
        thumbnail: info.thumbnail || "",
        duration,
        durationFormatted: formatDuration(duration),
        uploader: info.uploader || "Facebook Creator",
        viewCount: info.view_count || 0,
        platform: "facebook",
        originalUrl: resolvedUrl,
        engine: facebookHandler.engineName,
        processingMethod: facebookHandler.processingMethod,
        formats,
      };
    } catch (err1) {
      warn(`✗ [1/2] yt-dlp failed: ${err1.message.split("\n")[0]}`);
      errors.push(err1.message);
    }

    // Strategy 2: Facebook Video Embed Plugin + Page HTML extraction
    try {
      log(`▶ [2/2] Inspecting via Facebook Embed Plugin: ${resolvedUrl}`);
      return await inspectViaFacebookEmbedAndHtml(resolvedUrl);
    } catch (err2) {
      warn(`✗ [2/2] Embed extractor failed: ${err2.message}`);
      errors.push(err2.message);
    }

    const combined = errors.join(" | ");
    if (combined.includes("private") || combined.includes("login")) {
      throw new Error("This Facebook video is from a private group/account or requires login.");
    }
    throw new Error(`Failed to inspect Facebook video: ${errors[0]?.split("\n")[0] || errors[1] || "Unknown error"}`);
  },

  startStream({ url, formatSelector, mediaType, ffmpegPath, ytdlpPath, res, onCompleted, onError }) {
    const cleanUrl = cleanFacebookShareUrl(url);
    const rawSelector = formatSelector || "";
    const isAudio = mediaType === "audio" || rawSelector.startsWith("fbaudio:");

    if (rawSelector.startsWith("fbdirect:") || rawSelector.startsWith("fbaudio:")) {
      const directUrl = rawSelector.replace(/^fbdirect:|^fbaudio:/, "");
      if (isAudio) {
        return streamFfmpegDirect({
          ffmpegPath,
          ffmpegArgs: ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5", "-i", directUrl, "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3", "pipe:1"],
          res,
          onCompleted,
          onError,
          label: "FacebookDirectAudio",
        });
      }
      return streamHttpUrlDirect({
        url: directUrl,
        headers: { "Referer": "https://www.facebook.com/" },
        res,
        onCompleted,
        onError,
        label: "FacebookDirectVideo",
      });
    }

    const fbCookies = getOptionalFbCookiesPath();
    const commonArgs = ["--js-runtimes", "node"];
    if (fbCookies) commonArgs.push("--cookies", fbCookies);

    if (isAudio) {
      return streamYtDlpViaFfmpeg({
        ytdlpPath,
        ytdlpArgs: [...commonArgs, "-f", "bestaudio/best", "-o", "-", cleanUrl],
        ffmpegPath,
        ffmpegArgs: MP3_FFMPEG_ARGS,
        res,
        onCompleted,
        onError,
        label: "FacebookAudio",
      });
    }

    const effectiveFormat = rawSelector === "sd" ? "sd/best" : "hd/best";
    return streamYtDlpDirect({
      ytdlpPath,
      ytdlpArgs: [...commonArgs, "-f", effectiveFormat, "-o", "-", cleanUrl],
      res,
      onCompleted,
      onError,
      label: "FacebookVideo",
    });
  },
};
