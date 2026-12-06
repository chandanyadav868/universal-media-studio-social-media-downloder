import fs from "fs";
import path from "path";
import axios from "axios";
import { execFile, spawn } from "child_process";
import { formatDuration, sanitizeMediaUrl } from "./baseHandler.js";

const TAG = "[TwitterHandler]";
const log = (...a) => console.log(TAG, ...a);
const warn = (...a) => console.warn(TAG, ...a);

function getOptionalXCookiesPath() {
  const candidates = [
    path.resolve(process.cwd(), "x_cookies.txt"),
    path.resolve(process.cwd(), "backend", "x_cookies.txt"),
    path.resolve("/app", "x_cookies.txt"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).size > 10) {
      return c;
    }
  }
  return null;
}

function normalizeTwitterUrl(rawUrl) {
  let cleaned = sanitizeMediaUrl(rawUrl);
  try {
    const parsed = new URL(cleaned);
    parsed.searchParams.delete("s");
    parsed.searchParams.delete("ref_src");
    parsed.searchParams.delete("ref_url");
    if (["fxtwitter.com", "vxtwitter.com", "fixupx.com", "mobile.twitter.com"].includes(parsed.hostname.toLowerCase())) {
      parsed.hostname = "x.com";
    }
    cleaned = parsed.toString();
  } catch (e) {
    // Keep sanitized fallback
  }
  return cleaned;
}

function extractTweetId(url) {
  const match = (url || "").match(/(?:twitter\.com|x\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com)\/(?:.+\/)?status\/(\d+)/i);
  return match ? match[1] : null;
}

function parseDimensionsFromUrl(mediaUrl) {
  const match = (mediaUrl || "").match(/\/(\d{2,4})x(\d{2,4})\//);
  if (!match) return { width: 0, height: 0 };
  return { width: parseInt(match[1], 10) || 0, height: parseInt(match[2], 10) || 0 };
}

function estimateSizeMB(bitrateBps, durationSec, fallback = "8.5") {
  if (durationSec > 0 && bitrateBps > 0) {
    return ((bitrateBps * durationSec) / (8 * 1024 * 1024)).toFixed(1);
  }
  if (durationSec > 0) {
    return ((1400 * 1000 * durationSec) / (8 * 1024 * 1024)).toFixed(1);
  }
  return fallback;
}

function buildAudioFormat(duration, formatId = "bestaudio/best") {
  const mb = duration > 0 ? ((320 * duration * 1000) / (8 * 1024 * 1024)).toFixed(1) : "3.5";
  return {
    formatId,
    resolution: "MP3 Audio (320kbps)",
    ext: "mp3",
    hasAudio: true,
    filesizeMB: mb,
    filesizeApprox: `~${mb} MB`,
    vcodec: "none",
    isHd: false,
    is4k: false,
    isAudioOnly: true,
    note: "High-Bitrate 320kbps Audio Track",
    processingMethod: "Direct LAME MP3 Extraction",
  };
}

function parseYtDlpInfo(stdout, cleanUrl, formatPrefix = "") {
  const info = JSON.parse(stdout);
  const rawFormats = info.formats || [];
  const formats = [];
  const duration = info.duration || 0;

  // 1. Prefer progressive MP4 formats (http-* or direct twimg.com MP4s)
  let videoFormats = rawFormats.filter((f) =>
    (f.format_id && f.format_id.startsWith("http-")) ||
    (f.url && f.url.includes("twimg.com") && f.ext === "mp4" && !String(f.format_id || "").includes("audio"))
  );

  // 2. Fallback to HLS/M3U8 video formats when progressive MP4s are omitted
  if (videoFormats.length === 0) {
    videoFormats = rawFormats.filter((f) => f.vcodec && f.vcodec !== "none" && f.url);
  }

  if (videoFormats.length === 0) {
    throw new Error("No video formats found in post metadata.");
  }

  videoFormats.sort((a, b) => (b.height || 0) - (a.height || 0) || (b.tbr || 0) - (a.tbr || 0));

  const seenHeights = new Set();
  for (const fmt of videoFormats) {
    const height = fmt.height || (fmt.resolution ? parseInt(fmt.resolution.split("x")[1], 10) : 0) || 720;
    if (seenHeights.has(height)) continue;
    seenHeights.add(height);

    let calculatedMB = null;
    if (fmt.filesize) {
      calculatedMB = (fmt.filesize / (1024 * 1024)).toFixed(1);
    } else if (duration > 0) {
      calculatedMB = estimateSizeMB((fmt.tbr || 1400) * 1000, duration);
    }

    formats.push({
      formatId: `${formatPrefix}${fmt.format_id}`,
      resolution: `${height}p Video`,
      ext: "mp4",
      hasAudio: true,
      filesizeMB: calculatedMB || "8.5",
      filesizeApprox: calculatedMB ? `~${calculatedMB} MB` : null,
      vcodec: "h264",
      isHd: height >= 720,
      is4k: height >= 2160,
      note: `Crystal-Clear ${height}p Direct MP4 with Full Stereo Audio`,
      processingMethod: fmt.format_id?.startsWith("hls-") ? "HLS-to-MP4 Zero-Disk Stream" : "Direct Progressive MP4 Stream",
    });
  }

  formats.push(buildAudioFormat(duration, `${formatPrefix}bestaudio/best`));

  return {
    title: info.title || info.description?.substring(0, 60) || "X (Twitter) Video",
    thumbnail: info.thumbnail || "",
    duration,
    durationFormatted: formatDuration(duration),
    uploader: info.uploader || info.uploader_id || "Twitter User",
    viewCount: info.view_count || 0,
    platform: "twitter",
    originalUrl: cleanUrl,
    engine: twitterHandler.engineName,
    processingMethod: twitterHandler.processingMethod,
    formats,
  };
}

function runYtDlpInspect(ytdlpPath, args, cleanUrl, formatPrefix) {
  return new Promise((resolve, reject) => {
    execFile(ytdlpPath, args, { maxBuffer: 1024 * 1024 * 30, timeout: 30000 }, (error, stdout, stderr) => {
      if (error) {
        const errMsg = stderr || error.message || "";
        return reject(new Error(errMsg));
      }
      try {
        resolve(parseYtDlpInfo(stdout, cleanUrl, formatPrefix));
      } catch (parseErr) {
        reject(new Error(parseErr.message));
      }
    });
  });
}

async function inspectViaPublicFallback(cleanUrl) {
  const tweetId = extractTweetId(cleanUrl);
  if (!tweetId) {
    throw new Error("Could not extract Tweet/X post ID.");
  }

  let tweetData = null;
  let sourceName = "fxtwitter";

  try {
    const fxRes = await axios.get(`https://api.fxtwitter.com/i/status/${tweetId}`, {
      headers: { "User-Agent": "UniversalMediaStudio/1.0" },
      timeout: 10000,
    });
    if (fxRes.data?.code === 401) {
      throw new Error("This X/Twitter post is from a private account or requires login.");
    }
    if (fxRes.data?.code === 404) {
      throw new Error("Post not found. It may have been deleted.");
    }
    tweetData = fxRes.data?.tweet || fxRes.data;
  } catch (fxErr) {
    if (fxErr.response?.status === 404) {
      throw new Error("Post not found. It may have been deleted.");
    }
    if (fxErr.message?.includes("private account")) {
      throw fxErr;
    }
    sourceName = "vxtwitter";
    const vxRes = await axios.get(`https://api.vxtwitter.com/Twitter/status/${tweetId}`, {
      headers: { "User-Agent": "UniversalMediaStudio/1.0" },
      timeout: 10000,
    });
    tweetData = vxRes.data?.tweet || vxRes.data;
  }

  if (!tweetData) {
    throw new Error("Empty metadata returned from X/Twitter public fallback.");
  }

  const pickVideos = (t) => {
    if (!t) return [];
    const fxVideos = t.media?.videos || t.media?.all?.filter((m) => m.type === "video" || m.type === "gif") || [];
    if (fxVideos.length > 0) return fxVideos;
    const vxVideos = t.media_extended?.filter((m) => m.type === "video" || m.type === "gif") || [];
    return vxVideos;
  };

  // Support videos on the main tweet AND videos embedded inside a quoted tweet
  let targetTweet = tweetData;
  let videos = pickVideos(tweetData);
  let fromQuote = false;
  if (videos.length === 0 && tweetData.quote) {
    const quoteVideos = pickVideos(tweetData.quote);
    if (quoteVideos.length > 0) {
      videos = quoteVideos;
      targetTweet = tweetData.quote;
      fromQuote = true;
    }
  }

  if (videos.length === 0) {
    throw new Error("No video found in this X/Twitter post (it may contain only text or photos).");
  }

  const primaryVideo = videos[0];
  const duration = primaryVideo.duration || (primaryVideo.duration_millis ? primaryVideo.duration_millis / 1000 : 0) || 0;
  const formats = [];

  // Collect all MP4 variants from FxTwitter if provided
  const variants = Array.isArray(primaryVideo.variants) ? primaryVideo.variants : [];
  const mp4Variants = variants
    .filter((v) => v.url && (!v.content_type || v.content_type.includes("mp4")))
    .map((v) => {
      const dims = parseDimensionsFromUrl(v.url);
      const height = dims.height ? Math.min(dims.width, dims.height) : (primaryVideo.height ? Math.min(primaryVideo.width || primaryVideo.height, primaryVideo.height) : 720);
      return {
        url: v.url,
        bitrate: v.bitrate || 0,
        height,
      };
    })
    .sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);

  const seenUrls = new Set();
  const seenHeights = new Set();

  for (const variant of mp4Variants) {
    if (seenUrls.has(variant.url) || seenHeights.has(variant.height)) continue;
    seenUrls.add(variant.url);
    seenHeights.add(variant.height);

    const mb = estimateSizeMB(variant.bitrate, duration);
    formats.push({
      formatId: `direct:${variant.url}`,
      resolution: `${variant.height}p Video`,
      ext: "mp4",
      hasAudio: true,
      filesizeMB: mb,
      filesizeApprox: `~${mb} MB`,
      vcodec: "h264",
      isHd: variant.height >= 720,
      is4k: variant.height >= 2160,
      note: `Crystal-Clear ${variant.height}p Direct MP4 (${fromQuote ? "Quoted Post • " : ""}${sourceName})`,
      processingMethod: "Direct Progressive MP4 Stream",
    });
  }

  // Fallback to primary video URL if variants array was absent
  if (formats.length === 0 && primaryVideo.url) {
    const dims = parseDimensionsFromUrl(primaryVideo.url);
    const height = dims.height
      ? Math.min(dims.width, dims.height)
      : (primaryVideo.height ? Math.min(primaryVideo.width || primaryVideo.height, primaryVideo.height) : 720);
    const mb = estimateSizeMB(0, duration);

    formats.push({
      formatId: `direct:${primaryVideo.url}`,
      resolution: `${height}p Video`,
      ext: "mp4",
      hasAudio: true,
      filesizeMB: mb,
      filesizeApprox: `~${mb} MB`,
      vcodec: "h264",
      isHd: height >= 720,
      is4k: height >= 2160,
      note: `Original Quality ${height}p Direct MP4 (${fromQuote ? "Quoted Post • " : ""}${sourceName})`,
      processingMethod: "Direct Progressive MP4 Stream",
    });
  }

  const bestVideoUrl = mp4Variants[0]?.url || primaryVideo.url;
  if (bestVideoUrl) {
    formats.push(buildAudioFormat(duration, `directaudio:${bestVideoUrl}`));
  }

  const authorName = targetTweet.author?.name || targetTweet.user_name || targetTweet.author?.screen_name || "Twitter User";
  const rawTitle = (targetTweet.text || tweetData.text || "X (Twitter) Video").replace(/\s+/g, " ").trim();

  return {
    title: rawTitle.substring(0, 80) || "X (Twitter) Video",
    thumbnail: primaryVideo.thumbnail_url || primaryVideo.thumbnail || "",
    duration,
    durationFormatted: formatDuration(duration),
    uploader: authorName,
    viewCount: targetTweet.views || 0,
    platform: "twitter",
    originalUrl: cleanUrl,
    engine: `${twitterHandler.engineName} (${sourceName})`,
    processingMethod: twitterHandler.processingMethod,
    formats,
  };
}

function pipeFfmpegToResponse(ffmpegPath, ffmpegArgs, res, { onCompleted, onError, label = "ffmpeg" }) {
  const ffmpegProc = spawn(ffmpegPath, ffmpegArgs);
  let bytesStreamed = 0;

  ffmpegProc.stdout.on("data", (chunk) => {
    if (!res.writableEnded) {
      bytesStreamed += chunk.length;
      res.write(chunk);
    }
  });
  ffmpegProc.stdout.on("end", () => {
    if (!res.writableEnded) res.end();
    if (bytesStreamed > 0 && typeof onCompleted === "function") onCompleted();
  });
  ffmpegProc.on("error", (err) => {
    warn(`${label} error:`, err.message);
    if (typeof onError === "function") onError(err);
    if (!res.headersSent) res.status(500).send("Stream error");
  });

  return ffmpegProc;
}

function pipeYtDlpThroughFfmpeg(ytdlpPath, ytdlpArgs, ffmpegPath, ffmpegArgs, res, { onCompleted, onError }) {
  const ytdlpProc = spawn(ytdlpPath, ytdlpArgs);
  const ffmpegProc = pipeFfmpegToResponse(ffmpegPath, ffmpegArgs, res, { onCompleted, onError, label: "ffmpeg" });

  ytdlpProc.stdout.on("error", (err) => { if (err.code !== "EPIPE") warn("ytdlp stdout error:", err.message); });
  ffmpegProc.stdin.on("error", (err) => { if (err.code !== "EPIPE") warn("ffmpeg stdin error:", err.message); });
  ytdlpProc.stdout.pipe(ffmpegProc.stdin);

  ytdlpProc.on("error", (e) => {
    warn("yt-dlp error:", e.message);
    if (typeof onError === "function") onError(e);
  });

  return {
    cleanup() {
      try {
        ytdlpProc.kill("SIGKILL");
        ffmpegProc.kill("SIGKILL");
      } catch (e) {}
    },
  };
}

/**
 * Twitter / X.com Modular Handler
 * Provides multi-strategy extraction:
 * 1. yt-dlp Syndication API (fast path for standard public posts)
 * 2. yt-dlp Default / GraphQL extractor (with optional x_cookies.txt if present)
 * 3. FxTwitter / VxTwitter public fallback (sensitive-flagged public posts, quote-tweet videos, & syndication rate-limits)
 */
export const twitterHandler = {
  name: "Twitter / X",
  engineName: "Twitter Multi-Strategy Progressive Engine",
  processingMethod: "Zero-Disk Direct Progressive MP4 (1080p 60fps)",

  canHandle(url) {
    if (!url) return false;
    const lower = url.toLowerCase();
    return (
      lower.includes("twitter.com") ||
      lower.includes("x.com") ||
      lower.includes("fxtwitter.com") ||
      lower.includes("vxtwitter.com")
    );
  },

  async inspect(rawUrl, ytdlpPath) {
    const cleanUrl = normalizeTwitterUrl(rawUrl);
    const xCookies = getOptionalXCookiesPath();
    const errors = [];

    // Strategy 1: Syndication API (fast, no guest-token rate limits on standard public tweets)
    try {
      log(`▶ [1/3] Inspecting via yt-dlp Syndication: ${cleanUrl}`);
      return await runYtDlpInspect(
        ytdlpPath,
        [
          "--js-runtimes", "node",
          "--dump-single-json",
          "--no-warnings",
          "--no-playlist",
          "--skip-download",
          "--extractor-args", "twitter:api=syndication",
          cleanUrl,
        ],
        cleanUrl,
        ""
      );
    } catch (err1) {
      warn(`✗ [1/3] Syndication failed: ${err1.message.split("\n")[0]}`);
      errors.push(err1.message);
    }

    // Strategy 2: yt-dlp Default / GraphQL extractor (handles some posts blocked on syndication)
    try {
      log(`▶ [2/3] Inspecting via yt-dlp GraphQL/Default: ${cleanUrl}`);
      const gqlArgs = [
        "--js-runtimes", "node",
        "--dump-single-json",
        "--no-warnings",
        "--no-playlist",
        "--skip-download",
      ];
      if (xCookies) {
        gqlArgs.push("--cookies", xCookies);
      }
      gqlArgs.push(cleanUrl);
      return await runYtDlpInspect(ytdlpPath, gqlArgs, cleanUrl, "gql:");
    } catch (err2) {
      warn(`✗ [2/3] GraphQL/Default failed: ${err2.message.split("\n")[0]}`);
      errors.push(err2.message);
    }

    // Strategy 3: Public FxTwitter / VxTwitter fallback (sensitive public posts, quote-tweet videos, syndication limits)
    try {
      log(`▶ [3/3] Inspecting via FxTwitter/VxTwitter fallback: ${cleanUrl}`);
      return await inspectViaPublicFallback(cleanUrl);
    } catch (err3) {
      warn(`✗ [3/3] Public fallback failed: ${err3.message}`);
      errors.push(err3.message);
    }

    const combined = errors.join(" | ");
    if (combined.includes("private") || combined.includes("login")) {
      throw new Error("This X/Twitter post is from a private account or requires login.");
    }
    if (combined.includes("404") || combined.includes("Not Found") || combined.includes("deleted")) {
      throw new Error("Post not found. It may have been deleted.");
    }
    throw new Error(`Failed to inspect Twitter post: ${errors[errors.length - 1]?.split("\n")[0] || "Unknown error"}`);
  },

  /**
   * Builds the zero-disk streaming pipeline for Twitter / X
   */
  startStream({ url, formatSelector, mediaType, ffmpegPath, ytdlpPath, res, onCompleted, onError }) {
    const cleanUrl = normalizeTwitterUrl(url);
    const isAudio = mediaType === "audio" || (formatSelector || "").startsWith("directaudio:");
    const rawSelector = formatSelector || "best";

    // Case A: Direct URL extracted via FxTwitter / VxTwitter fallback
    if (rawSelector.startsWith("direct:") || rawSelector.startsWith("directaudio:")) {
      const directUrl = rawSelector.replace(/^directaudio:|^direct:/, "");

      if (isAudio) {
        const proc = pipeFfmpegToResponse(
          ffmpegPath,
          ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5", "-i", directUrl, "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3", "pipe:1"],
          res,
          { onCompleted, onError, label: "Direct audio ffmpeg" }
        );
        return { cleanup() { try { proc.kill("SIGKILL"); } catch (e) {} } };
      }

      if (directUrl.includes(".m3u8")) {
        const proc = pipeFfmpegToResponse(
          ffmpegPath,
          ["-i", directUrl, "-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"],
          res,
          { onCompleted, onError, label: "Direct HLS ffmpeg" }
        );
        return { cleanup() { try { proc.kill("SIGKILL"); } catch (e) {} } };
      }

      const controller = new AbortController();
      let bytesStreamed = 0;

      axios({
        method: "GET",
        url: directUrl,
        responseType: "stream",
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
          "Referer": "https://x.com/",
        },
        timeout: 30000,
      })
        .then((response) => {
          response.data.on("data", (chunk) => {
            if (!res.writableEnded) {
              bytesStreamed += chunk.length;
              res.write(chunk);
            }
          });
          response.data.on("end", () => {
            if (!res.writableEnded) res.end();
            if (bytesStreamed > 0 && typeof onCompleted === "function") onCompleted();
          });
          response.data.on("error", (err) => {
            warn("Direct MP4 stream error:", err.message);
            if (typeof onError === "function") onError(err);
            if (!res.writableEnded) res.end();
          });
        })
        .catch((err) => {
          if (err.name === "CanceledError" || err.code === "ERR_CANCELED") return;
          warn("Direct MP4 fetch error:", err.message);
          if (typeof onError === "function") onError(err);
          if (!res.headersSent) res.status(500).send("Stream error");
        });

      return {
        cleanup() {
          try { controller.abort(); } catch (e) {}
        },
      };
    }

    // Case B: yt-dlp extraction (Syndication or GraphQL fallback)
    const useGraphql = rawSelector.startsWith("gql:");
    const effectiveFormat = rawSelector.replace(/^gql:/, "") || "best";
    const xCookies = useGraphql ? getOptionalXCookiesPath() : null;

    const baseYtArgs = ["--js-runtimes", "node"];
    if (useGraphql) {
      if (xCookies) baseYtArgs.push("--cookies", xCookies);
    } else {
      baseYtArgs.push("--extractor-args", "twitter:api=syndication");
    }

    if (isAudio) {
      return pipeYtDlpThroughFfmpeg(
        ytdlpPath,
        [...baseYtArgs, "-f", "bestaudio/best", "-o", "-", cleanUrl],
        ffmpegPath,
        ["-i", "pipe:0", "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3", "pipe:1"],
        res,
        { onCompleted, onError }
      );
    }

    // If HLS format was selected, remux through ffmpeg so output is a valid fragmented MP4
    if (effectiveFormat.startsWith("hls-")) {
      return pipeYtDlpThroughFfmpeg(
        ytdlpPath,
        [...baseYtArgs, "-f", effectiveFormat, "-o", "-", cleanUrl],
        ffmpegPath,
        ["-i", "pipe:0", "-c", "copy", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", "pipe:1"],
        res,
        { onCompleted, onError }
      );
    }

    // Direct progressive stream: yt-dlp streams pre-muxed H.264+AAC MP4 directly
    const args = [...baseYtArgs, "-f", effectiveFormat, "-o", "-", cleanUrl];
    const streamerProcess = spawn(ytdlpPath, args);
    let bytesStreamed = 0;
    let ytdlpStderr = "";

    streamerProcess.stderr.on("data", (d) => { ytdlpStderr += d.toString(); });
    streamerProcess.stdout.on("data", (chunk) => {
      if (!res.writableEnded) {
        bytesStreamed += chunk.length;
        res.write(chunk);
      }
    });
    streamerProcess.stdout.on("end", () => {
      if (!res.writableEnded) res.end();
      if (bytesStreamed > 0 && typeof onCompleted === "function") onCompleted();
    });

    streamerProcess.on("error", (err) => {
      warn("Stream error:", err.message);
      if (typeof onError === "function") onError(err);
      if (!res.headersSent) res.status(500).send("Stream error");
    });

    streamerProcess.on("close", (code) => {
      log(`Progressive stream finished with code ${code}`);
      if (code !== 0 && code !== null && bytesStreamed === 0) {
        const err = new Error(`Twitter stream failed (code ${code}): ${ytdlpStderr.slice(-150)}`);
        if (typeof onError === "function") onError(err);
      }
      if (!res.writableEnded) res.end();
    });

    return {
      cleanup() {
        try {
          streamerProcess.kill("SIGKILL");
        } catch (e) {}
      },
    };
  },
};
