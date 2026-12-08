import fs from "fs";
import path from "path";
import axios from "axios";
import { execFile } from "child_process";
import {
  formatDuration,
  sanitizeMediaUrl,
  streamYtDlpViaFfmpeg,
  streamFfmpegDirect,
  streamHttpUrlDirect,
  MP3_FFMPEG_ARGS,
  MP4_REMUX_FFMPEG_ARGS,
} from "./baseHandler.js";

const TAG = "[RedditHandler]";
const log = (...a) => console.log(TAG, ...a);
const warn = (...a) => console.warn(TAG, ...a);

const REDDIT_USER_AGENT = "web:UniversalMediaStudio:v1.0 (by /u/universalmedia)";
const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

let cachedOAuthToken = null;
let cachedOAuthExpiry = 0;

export function getOptionalRedditCookiesPath() {
  const candidates = [
    path.resolve(process.cwd(), "reddit_cookies.txt"),
    path.resolve(process.cwd(), "backend", "reddit_cookies.txt"),
    path.resolve("/app", "reddit_cookies.txt"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).size > 10) {
      return c;
    }
  }
  return null;
}

/**
 * Fetches Reddit OAuth client_credentials token if REDDIT_CLIENT_ID & REDDIT_CLIENT_SECRET are configured.
 * Official free Reddit API (100 QPM) bypasses datacenter IP blocks cleanly.
 */
export async function getRedditOAuthToken() {
  const clientId = (process.env.REDDIT_CLIENT_ID || "").trim();
  const clientSecret = (process.env.REDDIT_CLIENT_SECRET || "").trim();
  if (!clientId || !clientSecret) return null;

  if (cachedOAuthToken && Date.now() < cachedOAuthExpiry - 60000) {
    return cachedOAuthToken;
  }

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const res = await axios.post(
    "https://www.reddit.com/api/v1/access_token",
    "grant_type=client_credentials",
    {
      headers: {
        Authorization: `Basic ${basic}`,
        "User-Agent": REDDIT_USER_AGENT,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      timeout: 10000,
    }
  );

  if (res.data?.access_token) {
    cachedOAuthToken = res.data.access_token;
    cachedOAuthExpiry = Date.now() + (res.data.expires_in || 3600) * 1000;
    return cachedOAuthToken;
  }
  return null;
}

export function extractRedditPostId(url) {
  const commentsMatch = (url || "").match(/\/comments\/([a-z0-9]+)/i);
  if (commentsMatch) return commentsMatch[1];
  const shortMatch = (url || "").match(/redd\.it\/([a-z0-9]+)/i);
  if (shortMatch) return shortMatch[1];
  return null;
}

/**
 * Resolves Reddit /s/... share links and redd.it shortlinks to canonical /comments/<id>/ URL.
 */
export async function resolveRedditUrl(rawUrl) {
  const clean = sanitizeMediaUrl(rawUrl);
  if (!/\/s\/|redd\.it/i.test(clean)) return clean;

  try {
    const res = await axios.get(clean, {
      headers: {
        "User-Agent": CHROME_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      maxRedirects: 6,
      timeout: 10000,
      validateStatus: (s) => s < 500,
    });
    const finalUrl = res.request?.res?.responseUrl || clean;
    if (finalUrl && finalUrl.includes("/comments/")) {
      return sanitizeMediaUrl(finalUrl);
    }
  } catch (e) {
    warn(`Share URL resolve failed for ${clean}: ${e.message}`);
  }
  return clean;
}

/**
 * Fetches post JSON via Reddit OAuth (if configured) or public .json endpoints.
 */
export async function fetchRedditPostJson(resolvedUrl) {
  let postId = extractRedditPostId(resolvedUrl);

  // If still an /s/ link that blocked redirect, check HTML canonical or Location manually
  if (!postId) {
    throw new Error("Could not extract Reddit post ID from URL.");
  }

  // 1. Official Reddit OAuth API (works reliably from datacenter VPS IPs)
  const token = await getRedditOAuthToken();
  if (token) {
    const res = await axios.get(`https://oauth.reddit.com/api/info?id=t3_${postId}&raw_json=1`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": REDDIT_USER_AGENT,
      },
      timeout: 10000,
    });
    const child = res.data?.data?.children?.[0]?.data;
    if (child) return child;
  }

  // 2. Public .json endpoints (works on residential IPs or unblocked posts)
  for (const endpoint of [
    `https://www.reddit.com/comments/${postId}.json?raw_json=1`,
    `https://old.reddit.com/comments/${postId}.json?raw_json=1`,
  ]) {
    try {
      const res = await axios.get(endpoint, {
        headers: {
          "User-Agent": REDDIT_USER_AGENT,
          "Accept": "application/json",
        },
        timeout: 9000,
      });
      const listing = Array.isArray(res.data) ? res.data[0] : res.data;
      const post = listing?.data?.children?.[0]?.data;
      if (post) return post;
    } catch (e) {
      // Try next endpoint
    }
  }

  return null;
}

function buildFormatsFromRedditPost(post, cleanUrl) {
  const target = post.crosspost_parent_list?.[0] || post;
  const redditVideo = target.secure_media?.reddit_video || target.media?.reddit_video;
  if (!redditVideo) {
    throw new Error("No video stream found in this Reddit post.");
  }

  const duration = redditVideo.duration || 0;
  const hlsUrl = redditVideo.hls_url ? redditVideo.hls_url.replace(/&amp;/g, "&") : null;
  const fallbackMp4 = redditVideo.fallback_url ? redditVideo.fallback_url.replace(/&amp;/g, "&") : null;
  const height = redditVideo.height || 720;

  const formats = [];
  if (hlsUrl) {
    const mb = duration > 0 ? ((1400 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "8.0";
    formats.push({
      formatId: `redhls:${hlsUrl}`,
      resolution: `${height}p HD Video (With Audio)`,
      ext: "mp4",
      hasAudio: true,
      filesizeMB: mb,
      filesizeApprox: `~${mb} MB`,
      vcodec: "h264",
      isHd: height >= 720,
      is4k: height >= 2160,
      note: `Muxed ${height}p Video + Synchronized Audio Stream`,
      processingMethod: "Zero-Disk HLS Remux (Video + Audio)",
    });
  } else if (fallbackMp4) {
    const mb = duration > 0 ? ((1200 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "7.0";
    formats.push({
      formatId: `redmp4:${fallbackMp4}`,
      resolution: `${height}p Video`,
      ext: "mp4",
      hasAudio: !redditVideo.is_gif,
      filesizeMB: mb,
      filesizeApprox: `~${mb} MB`,
      vcodec: "h264",
      isHd: height >= 720,
      is4k: height >= 2160,
      note: "Direct Reddit Video Stream",
      processingMethod: "Direct MP4 Stream",
    });
  }

  const audioSource = hlsUrl || fallbackMp4;
  if (audioSource && !redditVideo.is_gif) {
    const audioMb = duration > 0 ? ((320 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "2.5";
    formats.push({
      formatId: `redaudio:${audioSource}`,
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
  }

  const thumb = (target.preview?.images?.[0]?.source?.url || target.thumbnail || "").replace(/&amp;/g, "&");
  return {
    title: post.title || "Reddit Video",
    thumbnail: thumb.startsWith("http") ? thumb : "",
    duration,
    durationFormatted: formatDuration(duration),
    uploader: post.author ? `u/${post.author}` : "Reddit User",
    viewCount: post.ups || 0,
    platform: "reddit",
    originalUrl: cleanUrl,
    engine: redditHandler.engineName,
    processingMethod: redditHandler.processingMethod,
    formats,
  };
}

export const redditHandler = {
  name: "Reddit",
  engineName: "Reddit Multi-Strategy DASH/HLS Remuxer",
  processingMethod: "Zero-Disk Reddit Video + Audio Muxing",

  canHandle(url) {
    if (!url) return false;
    const lower = url.toLowerCase();
    return lower.includes("reddit.com") || lower.includes("redd.it") || lower.includes("v.redd.it");
  },

  async inspect(rawUrl, ytdlpPath) {
    const resolvedUrl = await resolveRedditUrl(rawUrl);
    const redditCookies = getOptionalRedditCookiesPath();
    const redditProxy = (process.env.REDDIT_PROXY_URL || process.env.YOUTUBE_PROXY_URL || "").trim();
    const errors = [];

    // Strategy 1: Official Reddit OAuth / JSON API (bypasses yt-dlp auth walls when REDDIT_CLIENT_ID is set)
    try {
      log(`▶ [1/3] Inspecting via Reddit JSON/OAuth: ${resolvedUrl}`);
      const post = await fetchRedditPostJson(resolvedUrl);
      if (post) {
        return buildFormatsFromRedditPost(post, resolvedUrl);
      }
      errors.push("Reddit public JSON returned empty or 403 Blocked.");
    } catch (err1) {
      warn(`✗ [1/3] Reddit JSON/OAuth failed: ${err1.message}`);
      errors.push(err1.message);
    }

    // Strategy 2: yt-dlp (with optional reddit_cookies.txt or REDDIT_PROXY_URL)
    try {
      log(`▶ [2/3] Inspecting via yt-dlp: ${resolvedUrl}`);
      const args = [
        "--user-agent", REDDIT_USER_AGENT,
        "--dump-single-json",
        "--no-warnings",
        "--no-playlist",
        "--skip-download",
      ];
      if (redditCookies) args.push("--cookies", redditCookies);
      if (redditProxy) args.push("--proxy", redditProxy);
      args.push(resolvedUrl);

      const stdout = await new Promise((resolve, reject) => {
        execFile(ytdlpPath, args, { maxBuffer: 1024 * 1024 * 30, timeout: 25000 }, (error, out, stderr) => {
          if (error) return reject(new Error(stderr || error.message));
          resolve(out);
        });
      });

      const info = JSON.parse(stdout);
      const duration = info.duration || 0;
      const formats = [
        {
          formatId: "bestvideo[vcodec^=avc]+bestaudio[ext=m4a]/bestvideo+bestaudio/best",
          resolution: `${info.height || 720}p HD Video (With Audio)`,
          ext: "mp4",
          hasAudio: true,
          filesizeMB: duration > 0 ? ((1400 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "8.5",
          filesizeApprox: duration > 0 ? `~${((1400 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1)} MB` : "~8.5 MB",
          vcodec: "h264",
          isHd: (info.height || 720) >= 720,
          is4k: (info.height || 0) >= 2160,
          note: "Muxed Reddit Video + Synchronized Audio",
          processingMethod: "Zero-Disk DASH Remux",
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
        title: info.title || "Reddit Video",
        thumbnail: info.thumbnail || "",
        duration,
        durationFormatted: formatDuration(duration),
        uploader: info.uploader || "Reddit User",
        viewCount: info.view_count || 0,
        platform: "reddit",
        originalUrl: resolvedUrl,
        engine: redditHandler.engineName,
        processingMethod: redditHandler.processingMethod,
        formats,
      };
    } catch (err2) {
      warn(`✗ [2/3] yt-dlp failed: ${err2.message.split("\n")[0]}`);
      errors.push(err2.message);
    }

    // Strategy 3: vxreddit / rxddit embed fallback
    const postId = extractRedditPostId(resolvedUrl);
    if (postId) {
      for (const mirrorBase of ["https://vxreddit.com", "https://rxddit.com"]) {
        try {
          const mirrorUrl = `${mirrorBase}/comments/${postId}`;
          const res = await axios.get(mirrorUrl, {
            headers: { "User-Agent": "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)" },
            timeout: 8000,
          });
          const html = typeof res.data === "string" ? res.data : "";
          const vidMatch =
            html.match(/<meta\s+property="og:video(?::url)?"\s+content="([^"]+)"/i) ||
            html.match(/<meta\s+name="twitter:player:stream"\s+content="([^"]+)"/i);
          if (vidMatch && vidMatch[1]) {
            const videoUrl = vidMatch[1].replace(/&amp;/g, "&");
            const thumbMatch = html.match(/<meta\s+property="og:image"\s+content="([^"]+)"/i);
            const titleMatch = html.match(/<meta\s+property="og:title"\s+content="([^"]+)"/i);
            return {
              title: titleMatch?.[1] || "Reddit Video",
              thumbnail: thumbMatch?.[1]?.replace(/&amp;/g, "&") || "",
              duration: 0,
              durationFormatted: "N/A",
              uploader: "Reddit",
              viewCount: 0,
              platform: "reddit",
              originalUrl: resolvedUrl,
              engine: `${redditHandler.engineName} (Embed Mirror)`,
              processingMethod: redditHandler.processingMethod,
              formats: [
                {
                  formatId: `redmp4:${videoUrl}`,
                  resolution: "HD Video (Original)",
                  ext: "mp4",
                  hasAudio: true,
                  filesizeMB: "8.0",
                  filesizeApprox: "~8.0 MB",
                  vcodec: "h264",
                  isHd: true,
                  is4k: false,
                  note: "Reddit Video Stream",
                  processingMethod: "Direct MP4 Stream",
                },
                {
                  formatId: `redaudio:${videoUrl}`,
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
        } catch (e) {
          // Continue
        }
      }
    }

    const joined = errors.join(" | ");
    if (/authentication|403|blocked|forbidden/i.test(joined)) {
      throw new Error(
        "Reddit blocked unauthenticated server access (403 / Auth Required). Set REDDIT_CLIENT_ID & REDDIT_CLIENT_SECRET (free Reddit App), or add backend/reddit_cookies.txt or REDDIT_PROXY_URL."
      );
    }
    throw new Error(`Failed to inspect Reddit video: ${errors[errors.length - 1]?.split("\n")[0] || "Unknown error"}`);
  },

  startStream({ url, formatSelector, mediaType, ffmpegPath, ytdlpPath, res, onCompleted, onError }) {
    const rawSelector = formatSelector || "";
    const isAudio = mediaType === "audio" || rawSelector.startsWith("redaudio:");

    if (rawSelector.startsWith("redhls:") || rawSelector.startsWith("redmp4:") || rawSelector.startsWith("redaudio:")) {
      const mediaUrl = rawSelector.replace(/^redhls:|^redmp4:|^redaudio:/, "");
      const ffmpegArgs = isAudio
        ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5", "-i", mediaUrl, "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3", "pipe:1"]
        : ["-i", mediaUrl, "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"];

      // Direct HTTP stream when it's an already-muxed MP4 and not audio
      if (rawSelector.startsWith("redmp4:") && !isAudio && !mediaUrl.includes(".m3u8")) {
        return streamHttpUrlDirect({
          url: mediaUrl,
          headers: { "Referer": "https://www.reddit.com/" },
          res,
          onCompleted,
          onError,
          label: "RedditHttpDirect",
        });
      }

      // Use ffmpeg directly for HLS or MP3 extraction
      return streamFfmpegDirect({
        ffmpegPath,
        ffmpegArgs,
        res,
        onCompleted,
        onError,
        label: "RedditFfmpegDirect",
      });
    }

    const redditCookies = getOptionalRedditCookiesPath();
    const redditProxy = (process.env.REDDIT_PROXY_URL || process.env.YOUTUBE_PROXY_URL || "").trim();
    const commonArgs = ["--user-agent", REDDIT_USER_AGENT];
    if (redditCookies) commonArgs.push("--cookies", redditCookies);
    if (redditProxy) commonArgs.push("--proxy", redditProxy);

    if (isAudio) {
      return streamYtDlpViaFfmpeg({
        ytdlpPath,
        ytdlpArgs: [...commonArgs, "-f", "bestaudio/best", "-o", "-", url],
        ffmpegPath,
        ffmpegArgs: MP3_FFMPEG_ARGS,
        res,
        onCompleted,
        onError,
        label: "RedditAudio",
      });
    }

    const effectiveFormat = rawSelector || "bestvideo[vcodec^=avc]+bestaudio[ext=m4a]/bestvideo+bestaudio/best";
    return streamYtDlpViaFfmpeg({
      ytdlpPath,
      ytdlpArgs: [...commonArgs, "--ffmpeg-location", ffmpegPath, "-f", effectiveFormat, "-o", "-", url],
      ffmpegPath,
      ffmpegArgs: MP4_REMUX_FFMPEG_ARGS,
      res,
      onCompleted,
      onError,
      label: "RedditVideo",
    });
  },
};
