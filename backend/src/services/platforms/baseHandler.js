import fs from "fs";
import axios from "axios";
import { execSync, spawn } from "child_process";
import ffmpegPath from "ffmpeg-static";

export const MP3_FFMPEG_ARGS = [
  "-i", "pipe:0",
  "-vn",
  "-c:a", "libmp3lame",
  "-q:a", "2",
  "-f", "mp3",
  "pipe:1",
];

export const MP4_REMUX_FFMPEG_ARGS = [
  "-fflags", "+genpts",
  "-i", "pipe:0",
  "-c:v", "copy",
  "-c:a", "aac",
  "-b:a", "192k",
  "-ac", "2",
  "-movflags", "frag_keyframe+empty_moov+default_base_moof",
  "-f", "mp4",
  "pipe:1",
];

/**
 * Common sanitization and helper utilities for platform handlers
 */
export function sanitizeMediaUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl.trim());
    parsed.searchParams.delete("utm_source");
    parsed.searchParams.delete("utm_medium");
    parsed.searchParams.delete("utm_campaign");
    parsed.searchParams.delete("fbclid");
    parsed.searchParams.delete("igsh");
    parsed.searchParams.delete("si");
    parsed.searchParams.delete("t");
    return parsed.toString();
  } catch (e) {
    return rawUrl.trim().split("?")[0];
  }
}

/**
 * Safely normalizes YouTube Shorts / youtu.be URLs to canonical watch?v= URLs
 * without introducing malformed double query strings (?v=ID?si=...).
 */
export function normalizeYoutubeUrl(rawUrl) {
  const cleaned = sanitizeMediaUrl(rawUrl);
  try {
    const parsed = new URL(cleaned);
    const host = parsed.hostname.toLowerCase();
    const shortsMatch = parsed.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]+)/);
    if (shortsMatch) {
      return `https://www.youtube.com/watch?v=${shortsMatch[1]}`;
    }
    if (host === "youtu.be") {
      const id = parsed.pathname.replace(/^\/+/, "").split("/")[0];
      if (id) {
        return `https://www.youtube.com/watch?v=${id}`;
      }
    }
  } catch (e) {
    // Fallback if URL parsing fails
  }
  return cleaned;
}

/**
 * Streams yt-dlp stdout directly to HTTP response with EPIPE and error safety.
 */
export function streamYtDlpDirect({ ytdlpPath, ytdlpArgs, res, onCompleted, onError, label = "DirectStream" }) {
  const proc = spawn(ytdlpPath, ytdlpArgs);
  let bytesStreamed = 0;
  let stderrBuf = "";
  let failed = false;

  proc.stderr.on("data", (d) => {
    stderrBuf += d.toString();
  });

  proc.stdout.on("data", (chunk) => {
    try {
      if (!res.writableEnded) {
        bytesStreamed += chunk.length;
        res.write(chunk);
      }
    } catch (err) {
      console.error(`[${label}] Write error:`, err.message);
    }
  });

  proc.stdout.on("end", () => {
    if (!res.writableEnded) res.end();
    if (bytesStreamed > 0 && typeof onCompleted === "function") {
      onCompleted();
    }
  });

  proc.on("error", (err) => {
    failed = true;
    console.error(`[${label}] yt-dlp error:`, err.message);
    if (typeof onError === "function") onError(err);
    if (!res.headersSent) res.status(500).send("Stream error");
  });

  proc.on("close", (code) => {
    if (code !== 0 && code !== null && bytesStreamed === 0 && !failed) {
      const err = new Error(`${label} failed (code ${code}): ${stderrBuf.slice(-150) || "Unknown error"}`);
      if (typeof onError === "function") onError(err);
      if (!res.headersSent) res.status(503).json({ success: false, error: err.message });
    }
    if (!res.writableEnded) res.end();
  });

  return {
    cleanup() {
      try {
        proc.kill("SIGKILL");
      } catch (e) {}
    },
  };
}

/**
 * Pipes yt-dlp stdout through ffmpeg to HTTP response with EPIPE and error safety.
 */
export function streamYtDlpViaFfmpeg({
  ytdlpPath,
  ytdlpArgs,
  ffmpegPath,
  ffmpegArgs,
  res,
  onCompleted,
  onError,
  label = "FfmpegStream",
}) {
  const ytdlpProc = spawn(ytdlpPath, ytdlpArgs);
  const ffmpegProc = spawn(ffmpegPath, ffmpegArgs);
  let bytesStreamed = 0;
  let streamFailed = false;
  let ytdlpStderr = "";

  const cleanup = () => {
    try { ytdlpProc.kill("SIGKILL"); } catch (e) {}
    try { ffmpegProc.kill("SIGKILL"); } catch (e) {}
  };

  ytdlpProc.stdout.on("error", (err) => {
    if (err.code !== "EPIPE") console.warn(`[${label}] ytdlp stdout error:`, err.message);
  });
  ffmpegProc.stdin.on("error", (err) => {
    if (err.code !== "EPIPE") console.warn(`[${label}] ffmpeg stdin error:`, err.message);
  });

  ytdlpProc.stdout.pipe(ffmpegProc.stdin);

  ytdlpProc.stderr.on("data", (d) => {
    ytdlpStderr += d.toString();
  });

  ffmpegProc.stdout.on("data", (chunk) => {
    try {
      if (!res.writableEnded) {
        bytesStreamed += chunk.length;
        res.write(chunk);
      }
    } catch (err) {
      console.error(`[${label}] Write error:`, err.message);
    }
  });

  ffmpegProc.stdout.on("end", () => {
    if (!res.writableEnded) res.end();
    if (bytesStreamed > 0 && typeof onCompleted === "function") {
      onCompleted();
    }
  });

  ytdlpProc.on("error", (err) => {
    streamFailed = true;
    console.error(`[${label}] yt-dlp error:`, err.message);
    if (typeof onError === "function") onError(err);
    cleanup();
  });

  ffmpegProc.on("error", (err) => {
    streamFailed = true;
    console.error(`[${label}] ffmpeg error:`, err.message);
    if (typeof onError === "function") onError(err);
    cleanup();
  });

  ytdlpProc.on("close", (code) => {
    if (code !== 0 && code !== null && bytesStreamed === 0) {
      streamFailed = true;
      const err = new Error(`yt-dlp failed (code ${code}): ${ytdlpStderr.slice(-150) || "Unknown error"}`);
      if (typeof onError === "function") onError(err);
    }
  });

  ffmpegProc.on("close", (code) => {
    if (code !== 0 && code !== null && bytesStreamed === 0 && !streamFailed) {
      const err = new Error(`ffmpeg failed (code ${code})`);
      if (typeof onError === "function") onError(err);
    }
    if (!res.writableEnded) res.end();
  });

  return { cleanup };
}

/**
 * Runs ffmpeg directly (without yt-dlp) and pipes stdout to HTTP response.
 */
export function streamFfmpegDirect({ ffmpegPath: binPath, ffmpegArgs, res, onCompleted, onError, label = "FfmpegDirect" }) {
  const ffmpegProc = spawn(binPath, ffmpegArgs);
  let bytesStreamed = 0;

  ffmpegProc.stdout.on("data", (chunk) => {
    try {
      if (!res.writableEnded) {
        bytesStreamed += chunk.length;
        res.write(chunk);
      }
    } catch (err) {
      console.error(`[${label}] Write error:`, err.message);
    }
  });

  ffmpegProc.stdout.on("end", () => {
    if (!res.writableEnded) res.end();
    if (bytesStreamed > 0 && typeof onCompleted === "function") onCompleted();
  });

  ffmpegProc.on("error", (err) => {
    console.error(`[${label}] ffmpeg error:`, err.message);
    if (typeof onError === "function") onError(err);
    if (!res.headersSent) res.status(500).send("Stream error");
  });

  ffmpegProc.on("close", (code) => {
    if (code !== 0 && code !== null && bytesStreamed === 0) {
      const err = new Error(`${label} failed (code ${code})`);
      if (typeof onError === "function") onError(err);
    }
    if (!res.writableEnded) res.end();
  });

  return {
    cleanup() {
      try { ffmpegProc.kill("SIGKILL"); } catch (e) {}
    },
  };
}

/**
 * Streams a direct CDN MP4/media URL via axios to HTTP response with zero disk writes.
 */
export function streamHttpUrlDirect({ url, headers = {}, res, onCompleted, onError, label = "HttpDirect" }) {
  const controller = new AbortController();
  let bytesStreamed = 0;

  axios({
    method: "GET",
    url,
    responseType: "stream",
    signal: controller.signal,
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      ...headers,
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
        console.error(`[${label}] Stream error:`, err.message);
        if (typeof onError === "function") onError(err);
        if (!res.writableEnded) res.end();
      });
    })
    .catch((err) => {
      if (err.name === "CanceledError" || err.code === "ERR_CANCELED") return;
      console.error(`[${label}] Fetch error:`, err.message);
      if (typeof onError === "function") onError(err);
      if (!res.headersSent) res.status(500).send("Stream error");
    });

  return {
    cleanup() {
      try { controller.abort(); } catch (e) {}
    },
  };
}

export function formatDuration(seconds) {
  if (!seconds || isNaN(seconds)) return "N/A";
  const s = Math.floor(seconds);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function getYtDlpPath() {
  return "yt-dlp";
}

export function getFfmpegPath() {
  // 1. Prioritize Linux / Docker native system ffmpeg (most stable, never segfaults with code -11)
  if (fs.existsSync("/usr/bin/ffmpeg")) return "/usr/bin/ffmpeg";
  if (fs.existsSync("/usr/local/bin/ffmpeg")) return "/usr/local/bin/ffmpeg";

  // 2. Check system PATH if available
  try {
    const isWindows = process.platform === "win32";
    const checkCmd = isWindows ? "where ffmpeg" : "which ffmpeg";
    const found = execSync(checkCmd, { stdio: ["ignore", "pipe", "ignore"] }).toString().trim().split(/\r?\n/)[0];
    if (found && fs.existsSync(found)) return found;
  } catch (e) {}

  // 3. Fallback to ffmpeg-static for environments without system ffmpeg (e.g. Windows dev)
  return ffmpegPath || "ffmpeg";
}
