import fs from "fs";
import path from "path";
import { execFile, spawn } from "child_process";
import { formatDuration, normalizeYoutubeUrl } from "./baseHandler.js";

/**
 * YouTube & YouTube Shorts Clean Authenticated Handler
 * Powered directly by cookies.txt with zero external proxy or sidecar container dependencies.
 */

const TAG = "[YouTubeHandler]";
const log = (...a) => console.log(TAG, ...a);
const warn = (...a) => console.warn(TAG, ...a);

const getCookiesPath = () => {
  // Check cwd and __dirname
  const candidates = [
    path.resolve(process.cwd(), "cookies.txt"),
    path.resolve(process.cwd(), "backend", "cookies.txt"),
    path.resolve("/app", "cookies.txt"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).size > 10) {
      return c;
    }
  }
  return candidates[0];
};

const baseArgs = (cookiesPath) => {
  const args = ["--force-ipv4"];
  if (cookiesPath && fs.existsSync(cookiesPath)) {
    args.push("--cookies", cookiesPath);
  }
  return args;
};

// One-time environment report
let envReportDone = false;
async function logEnvironmentReport(ytdlpPath) {
  if (envReportDone) return;
  envReportDone = true;

  const cookiesPath = getCookiesPath();
  const hasCookies = fs.existsSync(cookiesPath);

  log("================ ENVIRONMENT REPORT ================");
  log(`yt-dlp binary: ${ytdlpPath}`);
  const cookieContent = hasCookies ? fs.readFileSync(cookiesPath, "utf8") : "";
  const hasLoginInfo = cookieContent.includes("LOGIN_INFO");
  const hasSid = cookieContent.includes("SID");
  log(`cookies.txt path: ${cookiesPath} (${hasCookies ? `${fs.statSync(cookiesPath).size} bytes, LOGIN_INFO: ${hasLoginInfo ? "YES" : "NO"}, SID: ${hasSid ? "YES" : "NO"}` : "MISSING"})`);

  try {
    const r = await fetch("https://api.ipify.org?format=json", { signal: AbortSignal.timeout(4000) });
    const { ip } = await r.json();
    log(`Outbound egress IP: ${ip}`);
  } catch (e) {
    // ignore
  }

  await new Promise((resolve) => {
    execFile(ytdlpPath, ["--version"], { timeout: 10000 }, (_err, stdout) => {
      log(`yt-dlp version: ${(stdout || "").trim()}`);
      resolve();
    });
  });
  log("====================================================");
}

export const youtubeHandler = {
  name: "YouTube",
  engineName: "YouTube Studio DASH Remuxer (Authenticated Session + AAC)",
  processingMethod: "Zero-Disk DASH Muxing with Universal Stereo AAC",

  _lastSuccessfulStrategy: null,

  canHandle(url) {
    if (!url) return false;
    const lower = url.toLowerCase();
    return lower.includes("youtube.com") || lower.includes("youtu.be");
  },

  _getStrategies() {
    const cookiesPath = getCookiesPath();
    const hasCookies = cookiesPath && fs.existsSync(cookiesPath);
    const proxyUrl = (process.env.YOUTUBE_PROXY_URL || "").trim();
    const potProviderUrl = (process.env.YOUTUBE_POT_PROVIDER_URL || "").trim();

    const ejsArgs = ["--force-ipv4", "--js-runtimes", "deno", "--js-runtimes", "node", "--remote-components", "ejs:github"];
    if (proxyUrl) {
      ejsArgs.push("--proxy", proxyUrl);
    }
    if (potProviderUrl) {
      ejsArgs.push("--extractor-args", `youtubepot-bgutilhttp:base_url=${potProviderUrl}`);
    }

    const directCommon = [...ejsArgs];
    const authCommon = hasCookies ? [...ejsArgs, "--cookies", cookiesPath] : [...ejsArgs];

    const list = [];

    // 1. If a residential/WARP proxy or PO-Token provider is configured, try clean Direct/MWeb/iOS first
    //    Otherwise if cookies.txt exists on a datacenter VPS, prioritize authenticated TV/Web clients before unauth retries
    if (proxyUrl || potProviderUrl || !hasCookies) {
      list.push(
        {
          name: "Direct Extraction (Default / VisionOS)",
          args: [...directCommon],
        },
        {
          name: "Direct Extraction (iOS Client - No Cookies)",
          args: [...directCommon, "--extractor-args", "youtube:player_client=ios,mweb"],
        },
        {
          name: "Direct Extraction (Android Client)",
          args: [...directCommon, "--extractor-args", "youtube:player_client=android"],
        },
        {
          name: "Direct Extraction (Web + MWeb Client)",
          args: [...directCommon, "--extractor-args", "youtube:player_client=web,mweb"],
        }
      );
    }

    // 2. Authenticated Strategies (for datacenter VPS or age-restricted videos; ios is omitted since it rejects cookies)
    if (hasCookies) {
      list.push(
        {
          name: "Authenticated Session (TV Client)",
          args: [...authCommon, "--extractor-args", "youtube:player_client=tv"],
        },
        {
          name: "Authenticated Session (Web + MWeb Client)",
          args: [...authCommon, "--extractor-args", "youtube:player_client=web,mweb"],
        },
        {
          name: "Authenticated Session (Standard Web Client)",
          args: [...authCommon],
        }
      );

      // Final clean cookie-less fallback if cookies were flagged/rotated
      if (!proxyUrl && !potProviderUrl) {
        list.push(
          {
            name: "Direct Extraction (iOS Client - No Cookies)",
            args: [...directCommon, "--extractor-args", "youtube:player_client=ios,mweb"],
          },
          {
            name: "Direct Extraction (Android Client)",
            args: [...directCommon, "--extractor-args", "youtube:player_client=android"],
          }
        );
      }
    }

    return list;
  },

  _runInspect(cleanUrl, ytdlpPath, strategy, label) {
    return new Promise((resolve, reject) => {
      const args = [
        ...strategy.args,
        "-v",
        "--dump-single-json",
        "--no-playlist",
        "--skip-download",
        cleanUrl,
      ];

      log(`▶  ${label} "${strategy.name}"`);
      const t0 = Date.now();

      execFile(ytdlpPath, args, { maxBuffer: 1024 * 1024 * 50, timeout: 90000 }, (error, stdout, stderr) => {
        const ms = Date.now() - t0;
        const lines = (stderr || "").split("\n").map((l) => l.trim()).filter(Boolean);

        const interesting = /\[youtube\]|player|client|sign in|bot|http error|403|429|warning|error/i;
        const detail = lines.filter((l) => interesting.test(l) && !l.includes("Loaded ")).slice(-20);
        detail.forEach((l) => log(`  ↳ ${l}`));

        if (error) {
          const errLine = lines.find((l) => l.startsWith("ERROR:")) || lines[lines.length - 1] || error.message;
          warn(`✗  ${label} "${strategy.name}" failed in ${ms}ms: ${errLine}`);
          return reject(new Error(errLine || "yt-dlp inspection failed."));
        }

        log(`✓  ${label} "${strategy.name}" succeeded in ${ms}ms`);

        try {
          const info = JSON.parse(stdout);
          const rawFormats = info.formats || [];
          const formats = [];
          const duration = info.duration || 0;

          const videoFormats = rawFormats.filter(
            (f) => (f.vcodec && f.vcodec !== "none") || (f.height || f.resolution)
          );

          const formatsByResolution = new Map();
          for (const fmt of videoFormats) {
            const w = fmt.width || 0;
            const h = fmt.height || parseInt(fmt.resolution) || 0;
            const resHeight = Math.min(w, h) || h || 0;

            let targetHeight = 0;
            let label2 = "";
            if (resHeight >= 2160) { targetHeight = 2160; label2 = "2160p Video"; }
            else if (resHeight >= 1440) { targetHeight = 1440; label2 = "1440p Video"; }
            else if (resHeight >= 1080) { targetHeight = 1080; label2 = "1080p Video"; }
            else if (resHeight >= 720) { targetHeight = 720; label2 = "720p Video"; }
            else if (resHeight >= 480) { targetHeight = 480; label2 = "480p Video"; }
            else if (resHeight >= 360) { targetHeight = 360; label2 = "360p Video"; }
            else if (resHeight >= 240) { targetHeight = 240; label2 = "240p Video"; }

            if (targetHeight > 0) {
              const existing = formatsByResolution.get(targetHeight);
              const isH264 = (fmt.vcodec || "").toLowerCase().startsWith("avc1");
              const isExistingH264 = (existing?.vcodec || "").toLowerCase().startsWith("avc1");
              if (!existing || (isH264 && !isExistingH264) ||
                  (isH264 === isExistingH264 && (fmt.tbr || 0) > (existing.tbr || 0))) {
                formatsByResolution.set(targetHeight, { ...fmt, targetHeight, label: label2 });
              }
            }
          }

          const sortedHeights = Array.from(formatsByResolution.keys()).sort((a, b) => b - a);
          for (const height of sortedHeights) {
            const fmt = formatsByResolution.get(height);
            const videoFilesize = fmt.filesize || fmt.filesize_approx || 0;
            const audioFilesize = (128 * 1024 * duration) / 8;
            const totalBytes = videoFilesize > 0 ? videoFilesize + audioFilesize : 0;
            const filesizeMB = totalBytes > 0 ? (totalBytes / (1024 * 1024)).toFixed(1) : null;

            formats.push({
              formatId: `${fmt.format_id}+bestaudio[ext=m4a]/bestaudio/best`,
              resolution: fmt.label,
              ext: "mp4",
              hasAudio: true,
              filesizeMB,
              filesizeApprox: filesizeMB ? `~${filesizeMB} MB` : null,
              vcodec: fmt.vcodec || "avc1",
              isHd: height >= 720,
              is4k: height >= 2160,
              note: `Full ${fmt.label} with Synchronized Universal Audio`,
              processingMethod: "Zero-Disk DASH Remux (Universal AAC)",
            });
          }

          const audioBytes = (320 * 1024 * duration) / 8;
          const audioMB = audioBytes > 0 ? (audioBytes / (1024 * 1024)).toFixed(1) : null;
          formats.push({
            formatId: "bestaudio/best",
            resolution: "MP3 Audio (320kbps)",
            ext: "mp3",
            hasAudio: true,
            filesizeMB: audioMB,
            filesizeApprox: audioMB ? `~${audioMB} MB` : null,
            vcodec: "none",
            isHd: false,
            is4k: false,
            isAudioOnly: true,
            note: "High-Bitrate 320kbps Audio Track",
            processingMethod: "Direct LAME MP3 Extraction",
          });

          resolve({
            title: info.title || "YouTube Media",
            thumbnail: info.thumbnail || "",
            duration,
            durationFormatted: formatDuration(duration),
            uploader: info.uploader || info.channel || "YouTube Creator",
            viewCount: info.view_count || null,
            platform: "youtube",
            originalUrl: cleanUrl,
            engine: youtubeHandler.engineName,
            processingMethod: youtubeHandler.processingMethod,
            formats,
          });
        } catch (parseErr) {
          reject(new Error(`Failed to parse YouTube info: ${parseErr.message}`));
        }
      });
    });
  },

  async inspect(rawUrl, ytdlpPath) {
    await logEnvironmentReport(ytdlpPath);

    const cleanUrl = normalizeYoutubeUrl(rawUrl);
    const strategies = this._getStrategies();
    log(`Inspecting ${cleanUrl} (${strategies.length} strategies)`);

    const errors = [];
    for (let i = 0; i < strategies.length; i++) {
      const strategy = strategies[i];
      const label = `[${i + 1}/${strategies.length}]`;
      try {
        const result = await this._runInspect(cleanUrl, ytdlpPath, strategy, label);
        this._lastSuccessfulStrategy = strategy;
        return result;
      } catch (err) {
        const msg = err.message || "";
        errors.push(`${strategy.name}: ${msg}`);
        if (msg.includes("Private video") || msg.includes("Video unavailable") || msg.includes("This video is unavailable")) {
          throw err;
        }
      }
    }

    // Prefer surfacing authenticated / root-cause errors (bot check / reload / age) clearly
    const primaryError =
      errors.find((e) => /Authenticated Session.*(?:reload|sign in|bot|age|EJS)/i.test(e)) ||
      errors.find((e) => /reload|sign in|bot|age|EJS/i.test(e)) ||
      errors[0] ||
      "unknown error";

    if (/not a bot|Sign in to confirm|page needs to be reloaded/i.test(primaryError) && !process.env.YOUTUBE_PROXY_URL) {
      throw new Error(
        `Failed to inspect YouTube video: ${primaryError} — Tip: YouTube blocks datacenter VPS IPs. Set YOUTUBE_PROXY_URL (residential/WARP proxy) or YOUTUBE_POT_PROVIDER_URL in Coolify for permanent bypass.`
      );
    }
    throw new Error(`Failed to inspect YouTube video: ${primaryError}`);
  },

  startStream({ url, formatSelector, mediaType, ffmpegPath, ytdlpPath, res, onCompleted, onError }) {
    const cleanUrl = normalizeYoutubeUrl(url);

    const isAudio = mediaType === "audio" && !(formatSelector && (formatSelector.includes("+") || formatSelector === "hd" || formatSelector === "sd"));
    const cookiesPath = getCookiesPath();
    const common = baseArgs(cookiesPath);

    const strategies = this._getStrategies();
    const activeStrategy = this._lastSuccessfulStrategy || strategies[0];

    const ytdlpArgs = [
      ...activeStrategy.args,
      "--ffmpeg-location", ffmpegPath,
      "-f", isAudio ? "bestaudio/best" : (formatSelector || "bestvideo[vcodec^=avc1]+bestaudio[ext=m4a]/bestvideo+bestaudio/best"),
      "-o", "-",
      cleanUrl,
    ];

    const ffmpegArgs = isAudio
      ? ["-i", "pipe:0", "-vn", "-c:a", "libmp3lame", "-q:a", "2", "-f", "mp3", "pipe:1"]
      : [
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

    log(`▶  Stream (${isAudio ? "audio" : "video"}) using strategy "${activeStrategy.name}"`);

    const ytdlpProc = spawn(ytdlpPath, ytdlpArgs);
    const ffmpegProc = spawn(ffmpegPath, ffmpegArgs);

    let bytesStreamed = 0;
    let streamFailed = false;

    // Handle pipe errors so Node.js never crashes with unhandled EPIPE
    ytdlpProc.stdout.on("error", (err) => {
      if (err.code !== "EPIPE") {
        warn(`ytdlp stdout pipe error: ${err.message}`);
      }
    });

    ffmpegProc.stdin.on("error", (err) => {
      if (err.code !== "EPIPE") {
        warn(`ffmpeg stdin pipe error: ${err.message}`);
      }
    });

    ytdlpProc.stdout.pipe(ffmpegProc.stdin);

    ffmpegProc.stdout.on("data", (chunk) => {
      try {
        if (!res.writableEnded) {
          bytesStreamed += chunk.length;
          res.write(chunk);
        }
      } catch (err) {
        log(`Write stream error: ${err.message}`);
      }
    });

    ffmpegProc.stdout.on("end", () => {
      try {
        if (!res.writableEnded) {
          res.end();
        }
      } catch (e) {}
      if (bytesStreamed > 0) {
        log(`✓  Zero-disk stream completed successfully (${(bytesStreamed / (1024 * 1024)).toFixed(2)} MB).`);
        if (typeof onCompleted === "function") onCompleted();
      }
    });

    let ytdlpStderr = "";
    ytdlpProc.stderr.on("data", (d) => {
      ytdlpStderr += d.toString();
    });

    let ffmpegStderr = "";
    ffmpegProc.stderr.on("data", (d) => {
      ffmpegStderr += d.toString();
    });

    const cleanup = () => {
      try { ytdlpProc.kill("SIGKILL"); } catch (e) {}
      try { ffmpegProc.kill("SIGKILL"); } catch (e) {}
    };

    ytdlpProc.on("error", (err) => {
      warn(`yt-dlp stream process error: ${err.message}`);
      streamFailed = true;
      if (typeof onError === "function") onError(err);
      cleanup();
    });

    ffmpegProc.on("error", (err) => {
      warn(`ffmpeg stream process error: ${err.message}`);
      streamFailed = true;
      if (typeof onError === "function") onError(err);
      cleanup();
    });

    ytdlpProc.on("close", (code) => {
      if (code !== 0 && code !== null) {
        warn(`yt-dlp stream exited with code ${code}: ${ytdlpStderr.slice(-200)}`);
        if (bytesStreamed === 0) {
          streamFailed = true;
          const err = new Error(`yt-dlp stream failed (code ${code}): ${ytdlpStderr.slice(-150) || "Unknown error"}`);
          if (typeof onError === "function") onError(err);
        }
      }
    });

    ffmpegProc.on("close", (code) => {
      if (code !== 0 && code !== null) {
        warn(`ffmpeg stream exited with code ${code}`);
        if (bytesStreamed === 0 && !streamFailed) {
          const err = new Error(`ffmpeg stream failed (code ${code})`);
          if (typeof onError === "function") onError(err);
        }
      }
    });

    res.on("close", () => {
      cleanup();
    });

    return { cleanup };
  },
};