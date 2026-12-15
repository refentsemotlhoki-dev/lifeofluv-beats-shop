#!/usr/bin/env node
/**
 * LifeOfLuv Beat Drop Processor
 *
 * Watches (or scans on demand) the local "Beat Drop" folder:
 *   /Users/fentse/Desktop/LifeOfLuv Documentation/LOL website /Beat Drop
 *
 * Drop an audio file (.wav/.mp3/.m4a/.aiff/.flac) + visual (.mp4/.mov/.jpg/.png/.webp):
 *   - Either in a subfolder named after the beat (e.g. "Beat Drop/Shrimp | Gm 157bpm/")
 *   - Or directly in "Beat Drop/" with matching names (or 1 audio + 1 visual dropped together)
 *
 * Automatically:
 *   1. Waits until files finish copying (size-stability check).
 *   2. Extracts a thumbnail .jpg from the .mp4 (or optimizes the image) using ffmpeg.
 *   3. Converts the .wav to a fast-loading 192k .mp3 preview using ffmpeg.
 *   4. Parses Title, BPM, and Key from the folder/filename (or embedded audio tags).
 *   5. Prepends the beat to src/data/beats.json and saves assets to public/beats/.
 *   6. Moves original .wav + .mp4 safely into Beat Drop/Published/.
 *   7. Commits and pushes to GitHub (main) so Vercel auto-deploys live.
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, "..");
const LOL_ROOT = path.resolve(REPO_DIR, "..");
const DROP_DIR = process.env.BEAT_DROP_DIR || path.join(LOL_ROOT, "Beat Drop");
const PUBLISHED_DIR = path.join(DROP_DIR, "Published");
const PUBLIC_BEATS_DIR = path.join(REPO_DIR, "public", "beats");
const CATALOG_PATH = path.join(REPO_DIR, "src", "data", "beats.json");
const LOCK_FILE = "/tmp/lifeofluv-beatdrop.lock";

const FFMPEG = "/usr/local/bin/ffmpeg";
const FFPROBE = "/usr/local/bin/ffprobe";

const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".aiff", ".aif", ".flac"]);
const VIDEO_EXTS = new Set([".mp4", ".mov", ".m4v", ".webm"]);
const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp"]);

const MOOD_POOL = [
  "Moody",
  "Trap",
  "Upbeat",
  "Late night",
  "Trap soul",
  "Hard",
  "Drill",
  "Melodic",
  "Anthem",
  "Club",
  "Bounce",
  "Cinematic",
  "Dark",
  "Warm",
  "R&B",
  "Chill",
  "Aggressive",
  "Dreamy",
  "Gritty",
  "Smooth",
];

const DESCRIPTION_TEMPLATES = [
  (moods, key, bpm) => `A ${moods[0].toLowerCase()} groove built around ${key} at ${bpm} BPM.`,
  (moods, key, bpm) => `${bpm} BPM of ${moods.join(" and ").toLowerCase()} energy in ${key}.`,
  (moods, key, bpm) => `Slow-building ${moods[0].toLowerCase()} textures over a ${bpm} BPM pocket in ${key}.`,
  (moods, key, bpm) => `A ${moods.join(", ").toLowerCase()} instrumental in ${key}, sitting at ${bpm} BPM.`,
  (moods, key, bpm) => `${moods[0]} drums and a ${key} progression made for a ${bpm} BPM session.`,
  (moods, key, bpm) => `Runs ${bpm} BPM in ${key} with a ${moods.join(" / ").toLowerCase()} feel throughout.`,
];

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function notify(message, title = "LifeOfLuv Beat Drop") {
  try {
    const clean = message.replace(/"/g, '\\"');
    const cleanTitle = title.replace(/"/g, '\\"');
    spawnSync("osascript", ["-e", `display notification "${clean}" with title "${cleanTitle}"`]);
  } catch {
    // Non-fatal if osascript is unavailable
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function acquireLock() {
  if (fs.existsSync(LOCK_FILE)) {
    try {
      const pid = Number.parseInt(fs.readFileSync(LOCK_FILE, "utf8"), 10);
      if (pid && !Number.isNaN(pid)) {
        try {
          process.kill(pid, 0);
          return false; // Still running
        } catch {
          // Stale lock
        }
      }
    } catch {
      // Ignore
    }
  }
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  return true;
}

function releaseLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) fs.unlinkSync(LOCK_FILE);
  } catch {
    // Ignore
  }
}

async function waitForStableFiles(filePaths) {
  const snapshot = (paths) =>
    paths.map((p) => {
      const st = fs.statSync(p);
      return `${st.size}:${st.mtimeMs}`;
    });

  let prev = snapshot(filePaths);
  for (let i = 0; i < 10; i++) {
    await sleep(2000);
    const curr = snapshot(filePaths);
    if (curr.every((val, idx) => val === prev[idx])) {
      return true;
    }
    prev = curr;
  }
  return false;
}

function slugify(title) {
  return title
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function titleCase(str) {
  return str
    .trim()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function normalizeKey(raw) {
  const compact = raw.replace(/\s+/g, "");
  const match = /^([A-Ga-g])([#b]?)(maj|major|min|minor|m)?$/i.exec(compact);
  if (!match) return null;
  const [, letter, accidental, modeRaw] = match;
  const modeLower = (modeRaw || "").toLowerCase();
  const isMinor = modeLower === "m" || modeLower === "min" || modeLower === "minor";
  return `${letter.toUpperCase()}${accidental || ""} ${isMinor ? "minor" : "major"}`;
}

function parseMetadataFromName(rawName) {
  let text = rawName.trim();
  let bpm = null;
  let key = null;

  // Format 1: "Title | Key BPMbpm"
  if (text.includes("|")) {
    const [tPart, ...restParts] = text.split("|");
    const rest = restParts.join(" ").trim();
    const bpmMatch = /(\d{2,3})\s*(?:bpm)?/i.exec(rest);
    if (bpmMatch) {
      bpm = Number.parseInt(bpmMatch[1], 10);
    }
    const keyCandidate = rest.replace(/(\d{2,3})\s*(?:bpm)?/i, "").trim();
    const norm = normalizeKey(keyCandidate);
    if (norm) key = norm;
    return { title: titleCase(tPart), bpm, key };
  }

  // Format 2: Freeform e.g. "155 bpm walk it", "Walk It - Gm 155bpm", "Cold World 140bpm F#m"
  const bpmRegex = /\b(\d{2,3})\s*bpm\b/i;
  const bpmMatch = bpmRegex.exec(text);
  if (bpmMatch) {
    const n = Number.parseInt(bpmMatch[1], 10);
    if (n >= 50 && n <= 240) bpm = n;
    text = text.replace(bpmMatch[0], " ");
  }

  // Look for standalone key token like "F#m", "Gm", "Bbmin", "C major", "E minor"
  const keyPhraseRegex = /\b([A-G][#b]?)\s*(major|minor|maj|min)\b/i;
  const keyPhraseMatch = keyPhraseRegex.exec(text);
  if (keyPhraseMatch) {
    key = normalizeKey(`${keyPhraseMatch[1]}${keyPhraseMatch[2]}`);
    text = text.replace(keyPhraseMatch[0], " ");
  } else {
    const shortKeyRegex = /\b([A-G][#b]?m)\b/;
    const shortKeyMatch = shortKeyRegex.exec(text);
    if (shortKeyMatch) {
      key = normalizeKey(shortKeyMatch[1]);
      text = text.replace(shortKeyMatch[0], " ");
    }
  }

  // Strip leading track numbers like "29 " or "29-" if followed by a word, or punctuation separators
  text = text.replace(/^[\s\-_|]+|[\s\-_|]+$/g, "").replace(/\s{2,}/g, " ");
  if (!text) text = rawName;

  return { title: titleCase(text), bpm, key };
}

function probeAudioTags(audioPath) {
  try {
    const out = execFileSync(
      FFPROBE,
      ["-v", "error", "-show_entries", "format_tags", "-of", "json", audioPath],
      { encoding: "utf8" },
    );
    const data = JSON.parse(out);
    const tags = data?.format?.tags || {};
    const lower = Object.fromEntries(
      Object.entries(tags).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    const bpmRaw = lower.tbpm || lower.bpm;
    const keyRaw = lower.tkey || lower.initialkey || lower.key;
    const bpm = bpmRaw ? Number.parseInt(bpmRaw, 10) : null;
    const key = keyRaw ? normalizeKey(keyRaw) : null;
    return {
      bpm: bpm && bpm >= 50 && bpm <= 240 ? bpm : null,
      key,
    };
  } catch {
    return { bpm: null, key: null };
  }
}

function pickRandomMoods(count = 2) {
  const copy = [...MOOD_POOL];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, count);
}

function pickDescription(moods, key, bpm) {
  const tmpl = DESCRIPTION_TEMPLATES[Math.floor(Math.random() * DESCRIPTION_TEMPLATES.length)];
  return tmpl(moods, key, bpm);
}

function getVideoDuration(videoPath) {
  try {
    const out = execFileSync(
      FFPROBE,
      [
        "-v",
        "error",
        "-show_entries",
        "format=duration",
        "-of",
        "default=noprint_wrappers=1:nokey=1",
        videoPath,
      ],
      { encoding: "utf8" },
    );
    const dur = Number.parseFloat(out.trim());
    return Number.isFinite(dur) ? dur : 0;
  } catch {
    return 0;
  }
}

function extractThumbnail(visualPath, outJpgPath) {
  const ext = path.extname(visualPath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) {
    execFileSync(FFMPEG, [
      "-y",
      "-loglevel",
      "error",
      "-i",
      visualPath,
      "-vf",
      "scale='min(1200,iw)':-2",
      "-q:v",
      "2",
      outJpgPath,
    ]);
    return;
  }

  // Video screenshot: seek ~20% in (between 0.5s and 3s) to skip black fade-in frames
  const duration = getVideoDuration(visualPath);
  const seekSec = duration > 1.5 ? Math.min(Math.max(duration * 0.2, 0.5), 3.0) : 0;
  try {
    execFileSync(FFMPEG, [
      "-y",
      "-loglevel",
      "error",
      "-ss",
      seekSec.toFixed(2),
      "-i",
      visualPath,
      "-frames:v",
      "1",
      "-vf",
      "scale='min(1200,iw)':-2",
      "-q:v",
      "2",
      outJpgPath,
    ]);
  } catch {
    // Fallback to frame 0
    execFileSync(FFMPEG, [
      "-y",
      "-loglevel",
      "error",
      "-i",
      visualPath,
      "-frames:v",
      "1",
      "-vf",
      "scale='min(1200,iw)':-2",
      "-q:v",
      "2",
      outJpgPath,
    ]);
  }
}

function transcodeAudioPreview(audioPath, outMp3Path) {
  execFileSync(FFMPEG, [
    "-y",
    "-loglevel",
    "error",
    "-i",
    audioPath,
    "-vn",
    "-acodec",
    "libmp3lame",
    "-b:a",
    "192k",
    outMp3Path,
  ]);
}

function stemOf(filePath) {
  const base = path.basename(filePath, path.extname(filePath));
  return base
    .toLowerCase()
    .replace(/[-_\s]*(art|artwork|cover|thumb|thumbnail|video|visual|preview|master)$/i, "")
    .trim();
}

function discoverCandidates() {
  if (!fs.existsSync(DROP_DIR)) return [];
  const entries = fs.readdirSync(DROP_DIR, { withFileTypes: true });
  const jobs = [];

  const looseAudio = [];
  const looseVisual = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name.startsWith("_") || entry.name === "Published") {
      continue;
    }
    const full = path.join(DROP_DIR, entry.name);

    if (entry.isDirectory()) {
      const children = fs
        .readdirSync(full, { withFileTypes: true })
        .filter((c) => c.isFile() && !c.name.startsWith("."));

      const audios = children.filter((c) => AUDIO_EXTS.has(path.extname(c.name).toLowerCase()));
      const images = children.filter((c) => IMAGE_EXTS.has(path.extname(c.name).toLowerCase()));
      const videos = children.filter((c) => VIDEO_EXTS.has(path.extname(c.name).toLowerCase()));
      const visuals = [...images, ...videos];

      if (audios.length >= 1 && visuals.length >= 1) {
        jobs.push({
          rawName: entry.name,
          audioPath: path.join(full, audios[0].name),
          visualPath: path.join(full, visuals[0].name),
          sourceFolder: full,
          allFiles: children.map((c) => path.join(full, c.name)),
        });
      }
      continue;
    }

    if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (AUDIO_EXTS.has(ext)) looseAudio.push(full);
      else if (IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext)) looseVisual.push(full);
    }
  }

  // Pair loose files by matching stem first
  const usedAudio = new Set();
  const usedVisual = new Set();

  for (const a of looseAudio) {
    const aStem = stemOf(a);
    const match = looseVisual.find((v) => !usedVisual.has(v) && stemOf(v) === aStem);
    if (match) {
      usedAudio.add(a);
      usedVisual.add(match);
      jobs.push({
        rawName: path.basename(a, path.extname(a)),
        audioPath: a,
        visualPath: match,
        sourceFolder: null,
        allFiles: [a, match],
      });
    }
  }

  // Fallback: if exactly 1 unpaired audio + 1 unpaired visual sit in root, pair them
  const remAudio = looseAudio.filter((a) => !usedAudio.has(a));
  const remVisual = looseVisual.filter((v) => !usedVisual.has(v));
  if (remAudio.length === 1 && remVisual.length === 1) {
    jobs.push({
      rawName: path.basename(remAudio[0], path.extname(remAudio[0])),
      audioPath: remAudio[0],
      visualPath: remVisual[0],
      sourceFolder: null,
      allFiles: [remAudio[0], remVisual[0]],
    });
  }

  return jobs;
}

function loadCatalog() {
  if (!fs.existsSync(CATALOG_PATH)) return [];
  return JSON.parse(fs.readFileSync(CATALOG_PATH, "utf8"));
}

function saveCatalog(catalog) {
  fs.writeFileSync(CATALOG_PATH, JSON.stringify(catalog, null, 2) + "\n");
}

function uniqueSlug(baseSlug, catalog) {
  const existing = new Set(catalog.map((b) => b.slug));
  if (!existing.has(baseSlug)) return baseSlug;
  let n = 2;
  while (existing.has(`${baseSlug}-${n}`)) n++;
  return `${baseSlug}-${n}`;
}

function gitSyncBeforeEdit() {
  const runGit = (args) =>
    execFileSync("git", args, { cwd: REPO_DIR, encoding: "utf8", stdio: "pipe" });
  try {
    const dirty = runGit(["status", "--porcelain"]).trim();
    if (!dirty) {
      runGit(["pull", "--rebase", "origin", "main"]);
    }
  } catch (err) {
    log(`Warning: pre-sync git pull skipped (${err.message})`);
  }
}

function gitPublish(filesToAdd, title) {
  const runGit = (args) =>
    execFileSync("git", args, { cwd: REPO_DIR, encoding: "utf8", stdio: "pipe" });

  runGit(["add", ...filesToAdd]);
  const status = runGit(["status", "--porcelain"]);
  if (!status.trim()) {
    log("No git changes to commit.");
    return;
  }

  runGit(["commit", "-m", `beat: publish ${title}`]);
  runGit(["push", "origin", "main"]);
}

const DRY_RUN = process.argv.includes("--dry-run");

async function main() {
  fs.mkdirSync(DROP_DIR, { recursive: true });
  fs.mkdirSync(PUBLISHED_DIR, { recursive: true });
  fs.mkdirSync(PUBLIC_BEATS_DIR, { recursive: true });

  if (!acquireLock()) {
    log("Another beat-drop process is already running. Exiting.");
    return;
  }

  try {
    const jobs = discoverCandidates();
    if (jobs.length === 0) {
      return;
    }

    if (!DRY_RUN) gitSyncBeforeEdit();
    const catalog = loadCatalog();
    const filesToCommit = [];
    const publishedTitles = [];

    for (const job of jobs) {
      log(`Found beat candidate: "${job.rawName}"`);
      const stable = await waitForStableFiles([job.audioPath, job.visualPath]);
      if (!stable) {
        log(`Files for "${job.rawName}" are still being written — skipping this pass.`);
        continue;
      }

      const parsed = parseMetadataFromName(job.rawName);
      const audioTags = probeAudioTags(job.audioPath);

      const title = parsed.title;
      const bpm = parsed.bpm || audioTags.bpm || 140;
      const key = parsed.key || audioTags.key || "C minor";
      const slug = uniqueSlug(slugify(title) || `beat-${Date.now().toString(36)}`, catalog);

      const moods = pickRandomMoods(2);
      const description = pickDescription(moods, key, bpm);

      const outMp3 = DRY_RUN
        ? `/tmp/dryrun-${slug}.mp3`
        : path.join(PUBLIC_BEATS_DIR, `${slug}.mp3`);
      const outJpg = DRY_RUN
        ? `/tmp/dryrun-${slug}.jpg`
        : path.join(PUBLIC_BEATS_DIR, `${slug}.jpg`);

      log(`Processing "${title}" (${slug}) — ${bpm} BPM, ${key}...`);
      if (!DRY_RUN) notify(`Processing "${title}" (${bpm} BPM, ${key})…`);

      transcodeAudioPreview(job.audioPath, outMp3);
      extractThumbnail(job.visualPath, outJpg);

      if (DRY_RUN) {
        log(`DRY RUN OK: generated ${outMp3} & ${outJpg} (moods: ${moods.join(", ")})`);
        continue;
      }

      // Archive original files loosely in Published/ (avoiding overwrites on name collision)
      fs.mkdirSync(PUBLISHED_DIR, { recursive: true });
      for (const f of job.allFiles) {
        const base = path.basename(f);
        let dest = path.join(PUBLISHED_DIR, base);
        if (fs.existsSync(dest)) {
          dest = path.join(PUBLISHED_DIR, `${slug}-${base}`);
        }
        if (fs.existsSync(dest)) {
          const ext = path.extname(base);
          const name = path.basename(base, ext);
          let n = 2;
          while (fs.existsSync(path.join(PUBLISHED_DIR, `${slug}-${name}-${n}${ext}`))) n++;
          dest = path.join(PUBLISHED_DIR, `${slug}-${name}-${n}${ext}`);
        }
        fs.renameSync(f, dest);
      }
      if (job.sourceFolder && fs.existsSync(job.sourceFolder)) {
        try {
          fs.rmdirSync(job.sourceFolder);
        } catch {
          // Leave if non-empty
        }
      }

      const newBeat = {
        slug,
        title,
        bpm,
        key,
        mood: moods,
        description,
        artwork: `/beats/${slug}.jpg`,
        preview: `/beats/${slug}.mp3`,
        exclusiveSold: false,
      };

      // Prepend newest beat to the top of the store
      catalog.unshift(newBeat);
      saveCatalog(catalog);

      filesToCommit.push(CATALOG_PATH, outMp3, outJpg);
      publishedTitles.push(title);
      log(`Prepared "${title}" → /beats/${slug}`);
    }

    if (publishedTitles.length > 0) {
      log(`Pushing ${publishedTitles.length} beat(s) to GitHub/Vercel...`);
      gitPublish(filesToCommit, publishedTitles.join(", "));
      const summary = publishedTitles.join(", ");
      notify(`"${summary}" is deploying to lifeofluv.lol!`);
      log(`Successfully pushed: ${summary}`);
    }
  } catch (err) {
    console.error("Beat Drop error:", err);
    notify(`Beat Drop failed: ${err.message || err}`);
    process.exitCode = 1;
  } finally {
    releaseLock();
  }
}

main();
