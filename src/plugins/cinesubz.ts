
import type {
  WASocket,
  WAMessage
} from "@whiskeysockets/baileys";

import { Buffer } from "node:buffer";
import { lookup } from "node:dns/promises";
import {
  createReadStream,
  createWriteStream
} from "node:fs";
import {
  mkdtemp,
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  statfs
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  Readable,
  Transform
} from "node:stream";
import { pipeline } from "node:stream/promises";
import { spawn } from "node:child_process";
import { isIP } from "node:net";

import type {
  CommandContext,
  CommandHandler
} from "./types.js";

import {
  cinesubzSearch,
  cinesubzInfo,
  cinesubzDownload,
  createMovieDeliveryTask,
  claimMovieDeliveryTask,
  updateMovieDeliveryTask,
  type CineSubzInfoResponse,
  type CineSubzSearchResponse,
  type CineSubzDownloadResponse
} from "../worker-api.js";

const MAX_RESULTS = 8;
const MAX_QUALITIES = 6;
const STATE_TTL = 10 * 60 * 1000;

const GIB = 1024 ** 3;

const MAX_SOURCE_BYTES = 8 * GIB;
const SINGLE_FILE_LIMIT = 1.99 * GIB;
const TARGET_PART_BYTES = 1.6 * GIB;

const MIN_FREE_DISK_BYTES = 512 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const POSTER_TIMEOUT_MS = 15_000;
const MAX_SPLIT_ATTEMPTS = 8;
const MAX_POSTER_BYTES = 8 * 1024 * 1024;

type Movie = {
  title: string;
  url: string;
  type?: string;
  image?: string;
  rating?: string;
  badge?: string;
};

type MovieInfo = NonNullable<CineSubzInfoResponse["data"]>;

type PreparedPart = {
  path: string;
  name: string;
  size: number;
};

type PreparedDelivery = {
  directory: string;
  qualityUrl: string;
  parts: PreparedPart[];
  sentParts: number;
  totalBytes: number;
  mimetype: string;
};

type PendingState = {
  replyTo: string;
  expiresAt: number;
  stage: "results" | "qualities" | "delivering";
  movies?: Movie[];
  selectedMovie?: Movie;
  info?: MovieInfo;
  prepared?: PreparedDelivery;
};

type DownloadAsset = {
  url: string;
  name: string;
  size?: string;
};

type ProbeResult = {
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
  };
};

const pending = new Map<string, PendingState>();
const activeDeliveryTasks = new Set<Promise<void>>();

export async function waitForCineSubzDeliveries(): Promise<void> {
  await Promise.all([...activeDeliveryTasks]);
}

function stateKey(chat: string, sender: string): string {
  return JSON.stringify([chat, sender]);
}

function cleanupState(state: PendingState): void {
  if (!state.prepared) return;

  void cleanupPrepared(state.prepared).catch(error => {
    console.warn("CineSubz temporary cleanup failed:", error);
  });

  state.prepared = undefined;
}

function cleanExpiredStates(): void {
  const now = Date.now();

  for (const [key, state] of pending.entries()) {
    if (state.expiresAt <= now) {
      pending.delete(key);
      cleanupState(state);
    }
  }
}

function isCineSubzUrl(value: string): boolean {
  try {
    const url = new URL(value);

    return (
      url.protocol === "https:" &&
      (
        url.hostname === "cinesubz.net" ||
        url.hostname.endsWith(".cinesubz.net")
      ) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function getQuotedMessageId(
  message: WAMessage
): string | undefined {
  return (
    message.message?.extendedTextMessage?.contextInfo?.stanzaId ??
    message.message?.imageMessage?.contextInfo?.stanzaId ??
    message.message?.videoMessage?.contextInfo?.stanzaId ??
    undefined
  );
}

function getText(message: WAMessage): string {
  return (
    message.message?.conversation ??
    message.message?.extendedTextMessage?.text ??
    ""
  ).trim();
}

function extractYear(
  movie: Movie,
  info?: MovieInfo
): string {
  if (info?.year) {
    return String(info.year);
  }

  const match = movie.title.match(/\b(?:19|20)\d{2}\b/);

  return match?.[0] ?? "N/A";
}

function formatMovieResults(movies: Movie[]): string {
  return [
    "「𝑪𝑰𝑵𝑬𝑆𝑈𝐵𝑍 𝑅𝐸𝑆𝑈𝐿𝑇𝑆」",
    "",
    ...movies.flatMap((movie, index) => [
      `${index + 1}➢ \`${movie.title}\``,
      `    ⤷ 🎥 ${extractYear(movie)}`,
      ""
    ]),
    "📌 *Reply with the number to see details.*",
    "",
    "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣."
  ].join("\n");
}

function formatMovieInfo(
  movie: Movie,
  info: MovieInfo
): string {
  const qualities = (info.downloadLinks ?? [])
    .slice(0, MAX_QUALITIES);

  const rating =
    info.imdbRating ??
    info.rating ??
    movie.rating ??
    "N/A";

  const votes =
    info.imdbVotes ??
    info.votes ??
    "N/A";

  const title = info.title || movie.title;
  const year = info.year || extractYear(movie);

  const subtitleText = `${title} ${info.subtitleBy ?? ""}`;

  const subtitle = /sinhala/i.test(subtitleText)
    ? "Sinhala Subtitles"
    : info.subtitleBy || "N/A";

  const genres = (info.genres ?? [])
    .filter(Boolean)
    .slice(0, 8)
    .join(" · ") || "N/A";

  const description = (
    info.description || "No synopsis available."
  )
    .replace(/\s+/g, " ")
    .trim();

  function formatQuality(value: string): string {
    const cleaned = value
      .replace(/\s*•\s*English/gi, "")
      .replace(/\s*•\s*/g, " ")
      .trim();

    const match = cleaned.match(
      /^(.+?)\s+((?:\d+(?:\.\d+)?\s*(?:MB|GB)))/i
    );

    if (match) {
      return `${match[1]?.trim()} (${match[2]?.trim()})`;
    }

    return cleaned;
  }

  const qualityLines = qualities.map(
    (item, index) =>
      `${index + 1}➢ \`${formatQuality(item.info)}\``
  );

  const headerLines = [
    "🎬 *J.A.R.V.I.S. — MOVIE DETAILS*",
    "━━━━━━━━━━━━━━━━━━━━━━",
    `> 🎞️ *Title:* \`${title}\``,
    `> 🌐 *Subs:* \`${subtitle}\``,
    `> 📅 *Year:* \`${year}\``,
    `> ⭐ *IMDb:* \`${rating} (${votes})\``,
    `> 🕒 *Runtime:* \`${info.duration || "N/A"}\``,
    `> 🏷️ *Genres:* \`${genres}\``,
    "━━━━━━━━━━━━━━━━━━━━━━",
    "📝 *Synopsis:*",
    ">"
  ];

  const footerLines = [
    "━━━━━━━━━━━━━━━━━━━━━━",
    "💡 *Reply with a number to select quality*",
    "",
    ...qualityLines,
    "",
    "> #NOTE `[Large review files may be split into several parts.]`",
    "",
    "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣."
  ];

  const header = headerLines.join("\n");
  const footer = footerLines.join("\n");

  const maxSynopsisLength = Math.max(
    0,
    1024 - header.length - footer.length - 2
  );

  const synopsis = description.length > maxSynopsisLength
    ? `${description.slice(
        0,
        Math.max(0, maxSynopsisLength - 1)
      ).trimEnd()}…`
    : description;

  return `${header}${synopsis}\n${footer}`.slice(0, 1024);
}

function validateMovies(
  result: CineSubzSearchResponse
): Movie[] {
  if (result.success !== true) {
    throw new Error("CineSubz search was unsuccessful");
  }

  return (result.data?.movies ?? [])
    .filter(movie =>
      typeof movie.title === "string" &&
      typeof movie.url === "string" &&
      isCineSubzUrl(movie.url)
    )
    .slice(0, MAX_RESULTS);
}

function validateMovieInfo(
  result: CineSubzInfoResponse
): MovieInfo {
  if (result.success !== true || !result.data) {
    throw new Error("Movie review details are unavailable");
  }

  const downloadLinks = (
    result.data.downloadLinks ?? []
  )
    .filter(item =>
      typeof item.link === "string" &&
      typeof item.info === "string" &&
      isCineSubzUrl(item.link)
    )
    .slice(0, MAX_QUALITIES);

  return {
    ...result.data,
    downloadLinks
  };
}

function sanitizeFilename(value: string): string {
  const base = path.basename(value);

  const cleaned = base
    .replace(/[\/\\]/g, "_")
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^\.+/, "")
    .slice(0, 120);

  return cleaned || "NEXORA-Movie-Review";
}

function getDirectDownloadAsset(
  result: CineSubzDownloadResponse
): DownloadAsset {
  if (
    result.success !== true ||
    result.data?.success !== true
  ) {
    throw new Error(
      "Review file download could not be prepared"
    );
  }

  const direct = result.data.dl_links?.find(
    item =>
      typeof item.type === "string" &&
      item.type.toLowerCase() === "direct"
  );

  if (!direct?.url) {
    throw new Error(
      "No direct review file URL was returned"
    );
  }

  const url = new URL(direct.url);

  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    throw new Error("Invalid review file URL");
  }

  return {
    url: url.toString(),
    name: sanitizeFilename(
      result.data.name || "NEXORA-Movie-Review"
    ),
    size: result.data.size
  };
}

function isPublicIp(address: string): boolean {
  const version = isIP(address);

  if (version === 4) {
    const parts = address.split(".").map(Number);

    if (
      parts.length !== 4 ||
      parts.some(x => !Number.isInteger(x) || x < 0 || x > 255)
    ) {
      return false;
    }

    const [a, b, c] = parts;

    if (a === undefined || b === undefined || c === undefined) {
      return false;
    }

    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 2) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    ) {
      return false;
    }

    return true;
  }

  if (version === 6) {
    const normalized = address.toLowerCase();

    // Only accept globally routable unicast space.
    return (
      normalized.startsWith("2") ||
      normalized.startsWith("3")
    ) && !normalized.startsWith("2001:db8:");
  }

  return false;
}

async function validatePublicHttpsUrl(
  value: string
): Promise<URL> {
  const url = new URL(value);

  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password
  ) {
    throw new Error(
      "Only public HTTPS download URLs are accepted"
    );
  }

  let addresses: Array<{
    address: string;
    family: number;
  }>;

  if (isIP(url.hostname)) {
    addresses = [{
      address: url.hostname,
      family: isIP(url.hostname)
    }];
  } else {
    addresses = await lookup(url.hostname, {
      all: true,
      verbatim: true
    });
  }

  if (addresses.length === 0) {
    throw new Error(
      "Download hostname did not resolve"
    );
  }

  if (
    addresses.some(item => !isPublicIp(item.address))
  ) {
    throw new Error(
      "Download hostname resolved to a non-public address"
    );
  }

  return url;
}

async function checkFreeDisk(
  requiredBytes: number
): Promise<void> {
  const info = await statfs(tmpdir());

  const freeBytes =
    Number(info.bavail) * Number(info.bsize);

  if (
    freeBytes <
    requiredBytes + MIN_FREE_DISK_BYTES
  ) {
    throw new Error(
      "Not enough temporary disk space for this review file"
    );
  }
}

async function downloadReviewFile(
  asset: DownloadAsset,
  directory: string
): Promise<{
  filePath: string;
  size: number;
}> {
  const url = await validatePublicHttpsUrl(asset.url);

  const response = await fetch(url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    cache: "no-store"
  });

  if (!response.ok) {
    throw new Error(
      `Review file server returned HTTP ${response.status}`
    );
  }

  if (!response.body) {
    throw new Error(
      "Review file response has no body"
    );
  }

  const contentLength =
    response.headers.get("content-length");

  const declaredSize = contentLength
    ? Number(contentLength)
    : 0;

  if (
    !Number.isFinite(declaredSize) ||
    declaredSize < 0 ||
    declaredSize > MAX_SOURCE_BYTES
  ) {
    throw new Error(
      "Review file exceeds the configured size limit"
    );
  }

  if (declaredSize > 0) {
    await checkFreeDisk(declaredSize);
  } else {
    await checkFreeDisk(2 * GIB);
  }

  const filePath = path.join(
    directory,
    "source.download"
  );

  let receivedBytes = 0;

  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      receivedBytes += chunk.length;

      if (receivedBytes > MAX_SOURCE_BYTES) {
        callback(
          new Error(
            "Review file exceeds the configured size limit"
          )
        );
        return;
      }

      callback(null, chunk);
    }
  });

  try {
    const stream = Readable.fromWeb(
      response.body as import("node:stream/web")
        .ReadableStream<Uint8Array>
    );

    await pipeline(
      stream,
      limiter,
      createWriteStream(filePath, {
        flags: "wx"
      })
    );
  } catch (error) {
    await rm(filePath, {
      force: true
    }).catch(() => undefined);

    throw error;
  }

  if (receivedBytes === 0) {
    throw new Error("The review file is empty");
  }

  if (
    declaredSize > 0 &&
    receivedBytes !== declaredSize
  ) {
    throw new Error(
      "Downloaded file size does not match Content-Length"
    );
  }

  const fileStat = await stat(filePath);

  if (fileStat.size !== receivedBytes) {
    throw new Error(
      "Downloaded file size verification failed"
    );
  }

  return {
    filePath,
    size: fileStat.size
  };
}

function runProcess(
  command: string,
  args: string[]
): Promise<{
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    let settled = false;

    const fail = (error: Error): void => {
      if (settled) return;

      settled = true;

      try {
        child.kill("SIGKILL");
      } catch {
        // Process may already have exited.
      }

      reject(error);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", chunk => {
      if (settled) return;

      stdout += String(chunk);

      if (stdout.length > 2 * 1024 * 1024) {
        fail(
          new Error(
            `${command} output exceeded its limit`
          )
        );
      }
    });

    child.stderr.on("data", chunk => {
      stderr += String(chunk);

      if (stderr.length > 12_000) {
        stderr = stderr.slice(-12_000);
      }
    });

    child.once("error", error => {
      fail(error);
    });

    child.once("close", code => {
      if (settled) return;

      settled = true;

      if (code === 0) {
        resolve({
          stdout,
          stderr
        });
      } else {
        reject(
          new Error(
            `${command} failed (${code}): ${stderr.slice(-2000)}`
          )
        );
      }
    });
  });
}

async function probeMedia(
  filePath: string
): Promise<{
  extension: ".mp4" | ".mkv";
  mimetype: string;
  duration: number;
}> {
  const result = await runProcess("ffprobe", [
    "-v", "error",
    "-show_entries", "format=format_name,duration",
    "-of", "json",
    filePath
  ]);

  const probe = JSON.parse(
    result.stdout
  ) as ProbeResult;

  const format = probe.format?.format_name || "";
  const duration = Number(
    probe.format?.duration || "0"
  );

  if (
    !Number.isFinite(duration) ||
    duration <= 0
  ) {
    throw new Error("Invalid video duration");
  }

  if (format.includes("matroska")) {
    return {
      extension: ".mkv",
      mimetype: "video/x-matroska",
      duration
    };
  }

  if (
    format.includes("mp4") ||
    format.includes("mov")
  ) {
    return {
      extension: ".mp4",
      mimetype: "video/mp4",
      duration
    };
  }

  throw new Error(
    "Only MP4 and MKV review videos are supported"
  );
}

function makePartName(
  baseName: string,
  index: number,
  total: number,
  extension: string
): string {
  return (
    `${baseName}.part-${String(index).padStart(2, "0")}` +
    `-of-${String(total).padStart(2, "0")}${extension}`
  );
}

async function splitReviewFile(
  sourcePath: string,
  directory: string,
  originalName: string
): Promise<{
  parts: PreparedPart[];
  mimetype: string;
}> {
  const sourceStat = await stat(sourcePath);
  const media = await probeMedia(sourcePath);

  const baseName = sanitizeFilename(
    path.parse(originalName).name
  );

  if (sourceStat.size <= SINGLE_FILE_LIMIT) {
    const finalPath = path.join(
      directory,
      `${baseName}${media.extension}`
    );

    await rename(sourcePath, finalPath);

    return {
      parts: [{
        path: finalPath,
        name: `${baseName}${media.extension}`,
        size: sourceStat.size
      }],
      mimetype: media.mimetype
    };
  }

  // Splitting needs additional disk space for the output files.
  await checkFreeDisk(sourceStat.size);

  let partCount =
    sourceStat.size <= 3 * GIB
      ? 2
      : Math.ceil(
          sourceStat.size / TARGET_PART_BYTES
        );

  for (
    let attempt = 0;
    attempt < MAX_SPLIT_ATTEMPTS;
    attempt++
  ) {
    const outputDirectory = path.join(
      directory,
      `split-${attempt}`
    );

    await rm(outputDirectory, {
      recursive: true,
      force: true
    });

    await mkdir(outputDirectory, {
      recursive: true
    });

    const outputPattern = path.join(
      outputDirectory,
      `part-%03d${media.extension}`
    );

    await runProcess("ffmpeg", [
      "-hide_banner",
      "-loglevel", "error",
      "-y",
      "-i", sourcePath,
      "-map", "0",
      "-c", "copy",
      "-f", "segment",
      "-segment_time",
      String(media.duration / partCount),
      "-reset_timestamps", "1",
      "-segment_format",
      media.extension === ".mp4"
        ? "mp4"
        : "matroska",
      outputPattern
    ]);

    const names = (
      await readdir(outputDirectory)
    )
      .filter(name =>
        name.endsWith(media.extension)
      )
      .sort();

    if (names.length < 2) {
      throw new Error(
        "FFmpeg did not create multiple video parts"
      );
    }

    const parts: PreparedPart[] = [];

    for (
      let index = 0;
      index < names.length;
      index++
    ) {
      const filename = names[index];

      if (!filename) continue;

      const filePath = path.join(
        outputDirectory,
        filename
      );

      const fileStat = await stat(filePath);

      parts.push({
        path: filePath,
        name: makePartName(
          baseName,
          index + 1,
          names.length,
          media.extension
        ),
        size: fileStat.size
      });
    }

    const oversized = parts.some(
      part => part.size > TARGET_PART_BYTES
    );

    if (!oversized) {
      return {
        parts,
        mimetype: media.mimetype
      };
    }

    partCount = Math.max(
      partCount + 1,
      Math.ceil(
        sourceStat.size / TARGET_PART_BYTES
      )
    );
  }

  throw new Error(
    "Could not split the review video into acceptable file sizes"
  );
}

async function prepareDelivery(
  asset: DownloadAsset,
  qualityUrl: string
): Promise<PreparedDelivery> {
  const directory = await mkdtemp(
    path.join(tmpdir(), "nexora-review-")
  );

  try {
    const downloaded = await downloadReviewFile(
      asset,
      directory
    );

    const prepared = await splitReviewFile(
      downloaded.filePath,
      directory,
      asset.name
    );

    const totalBytes = prepared.parts.reduce(
      (total, part) => total + part.size,
      0
    );

    return {
      directory,
      qualityUrl,
      parts: prepared.parts,
      sentParts: 0,
      totalBytes,
      mimetype: prepared.mimetype
    };
  } catch (error) {
    await rm(directory, {
      recursive: true,
      force: true
    }).catch(() => undefined);

    throw error;
  }
}

async function cleanupPrepared(
  prepared: PreparedDelivery
): Promise<void> {
  await rm(prepared.directory, {
    recursive: true,
    force: true
  });
}

function formatBytes(bytes: number): string {
  return `${(bytes / GIB).toFixed(2)} GB`;
}

async function sendPreparedParts(
  socket: WASocket,
  jid: string,
  message: WAMessage,
  movie: Movie,
  qualityInfo: string,
  prepared: PreparedDelivery,
  onSendAttempt: () => void
): Promise<void> {
  for (
    let index = prepared.sentParts;
    index < prepared.parts.length;
    index++
  ) {
    const part = prepared.parts[index];

    if (!part) {
      throw new Error(
        "Prepared review part is missing"
      );
    }

    const fileStat = await stat(part.path);

    if (
      fileStat.size !== part.size ||
      fileStat.size === 0
    ) {
      throw new Error(
        "Prepared review part failed size verification"
      );
    }

    const caption = [
      "「𝑁𝐸𝑋𝑂𝑅𝐴 𝑀𝑂𝑉𝐼𝐸 𝑅𝐸𝑉𝐼𝐸𝑊」",
      "",
      `🎬 ${movie.title}`,
      `🎥 ${qualityInfo}`,
      `📦 ${formatBytes(part.size)}`,
      `📁 Part ${index + 1}/${prepared.parts.length}`,
      "",
      "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣."
    ].join("\n");

    // Once this callback runs, the send outcome may be uncertain
    // even if sendMessage later rejects.
    onSendAttempt();

    const sent = await socket.sendMessage(
      jid,
      {
        document: {
          stream: createReadStream(part.path)
        },
        mimetype: prepared.mimetype,
        fileName: part.name,
        caption
      },
      {
        quoted: message
      }
    );

    if (!sent?.key?.id) {
      throw new Error(
        `WhatsApp did not confirm message ${index + 1}`
      );
    }

    prepared.sentParts = index + 1;
  }
}

async function sendPosterDetails(
  socket: WASocket,
  jid: string,
  message: WAMessage,
  movie: Movie,
  info: MovieInfo
): Promise<WAMessage> {
  const caption = formatMovieInfo(movie, info);
  const imageUrl = movie.image;

  if (imageUrl) {
    try {
      const parsed = await validatePublicHttpsUrl(
        imageUrl
      );

      const response = await fetch(parsed, {
        redirect: "error",
        signal: AbortSignal.timeout(POSTER_TIMEOUT_MS),
        cache: "no-store"
      });

      if (!response.ok || !response.body) {
        throw new Error(
          "Poster image unavailable"
        );
      }

      const length = Number(
        response.headers.get("content-length") || "0"
      );

      if (
        !Number.isFinite(length) ||
        length < 0 ||
        length > MAX_POSTER_BYTES
      ) {
        throw new Error(
          "Poster image too large"
        );
      }

      const image = Buffer.from(
        await response.arrayBuffer()
      );

      if (
        image.length === 0 ||
        image.length > MAX_POSTER_BYTES
      ) {
        throw new Error(
          "Invalid poster image size"
        );
      }

      const sent = await socket.sendMessage(
        jid,
        {
          image,
          caption
        },
        {
          quoted: message
        }
      );

      if (sent?.key?.id) {
        return sent;
      }
    } catch (error) {
      console.warn(
        "CineSubz poster could not be loaded:",
        error
      );
    }
  }

  const sent = await socket.sendMessage(
    jid,
    {
      text: caption
    },
    {
      quoted: message
    }
  );

  if (!sent?.key?.id) {
    throw new Error(
      "Could not register movie review details message"
    );
  }

  return sent;
}

export const cinesubzCommand: CommandHandler = async ({
  socket,
  message,
  jid,
  sender,
  args
}: CommandContext): Promise<void> => {
  const query = args.join(" ").trim();

  if (!query) {
    await socket.sendMessage(
      jid,
      {
        text: "🎬 Usage: .cinesubz <movie name>"
      },
      {
        quoted: message
      }
    );

    return;
  }

  cleanExpiredStates();

  const key = stateKey(jid, sender);

  // Remove any previous selection belonging to this user/chat.
  const previous = pending.get(key);

  if (previous) {
    pending.delete(key);
    cleanupState(previous);
  }

  try {
    const result = await cinesubzSearch(query);
    const movies = validateMovies(result);

    if (movies.length === 0) {
      await socket.sendMessage(
        jid,
        {
          text: "❌ No CineSubz review results found."
        },
        {
          quoted: message
        }
      );

      return;
    }

    const sent = await socket.sendMessage(
      jid,
      {
        text: formatMovieResults(movies)
      },
      {
        quoted: message
      }
    );

    if (!sent?.key?.id) {
      throw new Error(
        "Could not register CineSubz search message"
      );
    }

    pending.set(key, {
      replyTo: sent.key.id,
      expiresAt: Date.now() + STATE_TTL,
      stage: "results",
      movies
    });
  } catch (error) {
    console.error(
      "CineSubz search failed:",
      error
    );

    await socket.sendMessage(
      jid,
      {
        text: "❌ CineSubz search failed. Please try again later."
      },
      {
        quoted: message
      }
    );
  }
};

export async function handleCineSubzReply(
  socket: WASocket,
  message: WAMessage,
  jid: string,
  sender: string
): Promise<boolean> {
  cleanExpiredStates();

  const key = stateKey(jid, sender);
  const state = pending.get(key);

  if (
    !state ||
    state.expiresAt <= Date.now()
  ) {
    return false;
  }

  const quotedId = getQuotedMessageId(message);

  if (
    !quotedId ||
    quotedId !== state.replyTo
  ) {
    return false;
  }

  const answer = getText(message);

  if (!/^\d{1,2}$/.test(answer)) {
    return false;
  }

  const selected = Number(answer);

  if (state.stage === "delivering") {
    await socket.sendMessage(
      jid,
      {
        text:
          "⏳ This review delivery is already being processed. " +
          "Please wait for its result."
      },
      {
        quoted: message
      }
    );

    return true;
  }

  if (state.stage === "results") {
    const movie = state.movies?.[selected - 1];

    if (
      !movie ||
      !isCineSubzUrl(movie.url)
    ) {
      return false;
    }

    try {
      const info = validateMovieInfo(
        await cinesubzInfo(movie.url)
      );

      const sent = await sendPosterDetails(
        socket,
        jid,
        message,
        movie,
        info
      );

      if (!sent.key.id) {
        throw new Error(
          "Movie details message ID is missing"
        );
      }

      state.stage = "qualities";
      state.replyTo = sent.key.id;
      state.info = info;
      state.selectedMovie = movie;
      state.movies = undefined;
      state.expiresAt = Date.now() + STATE_TTL;

      pending.set(key, state);
    } catch (error) {
      console.error(
        "CineSubz review details failed:",
        error
      );

      await socket.sendMessage(
        jid,
        {
          text: "❌ Could not load the movie review details."
        },
        {
          quoted: message
        }
      );
    }

    return true;
  }

  if (state.stage === "qualities") {
    const movie = state.selectedMovie;
    const quality = state.info?.downloadLinks?.[
      selected - 1
    ];

    if (
      !movie ||
      !quality ||
      !isCineSubzUrl(quality.link)
    ) {
      return false;
    }

    state.stage = "delivering";
    state.expiresAt = Date.now() + STATE_TTL;

    pending.set(key, state);

    const deliveryTask = (async (): Promise<void> => {
      let taskId: string | undefined;

      let whatsappSendAttempted = false;
      let taskMarkedSent = false;

      try {
        const created = await createMovieDeliveryTask({
          movie_url: movie.url,
          quality_url: quality.link,
          recipient_jid: jid,
          quality: quality.info
        });

        if (
          !created.task_id ||
          !created.worker_id
        ) {
          throw new Error(
            "Delivery task creation returned invalid data"
          );
        }

        taskId = created.task_id;

        const claimed = await claimMovieDeliveryTask(
          taskId
        );

        if (
          !claimed ||
          claimed.task_id !== taskId ||
          claimed.recipient_jid !== jid ||
          claimed.source_url !== quality.link
        ) {
          throw new Error(
            "Delivery task verification failed"
          );
        }

        await updateMovieDeliveryTask(
          taskId,
          "sending"
        );

        let prepared = state.prepared;

        if (
          prepared &&
          prepared.qualityUrl !== quality.link
        ) {
          await cleanupPrepared(prepared);

          state.prepared = undefined;
          prepared = undefined;
        }

        if (prepared) {
          // Verify the saved temporary files still exist.
          for (const part of prepared.parts) {
            const fileStat = await stat(part.path);

            if (
              fileStat.size !== part.size ||
              fileStat.size === 0
            ) {
              throw new Error(
                "Previously prepared review files are no longer valid"
              );
            }
          }
        }

        if (!prepared) {
          const resolved = await cinesubzDownload(
            quality.link
          );

          const asset = getDirectDownloadAsset(
            resolved
          );

          prepared = await prepareDelivery(
            asset,
            quality.link
          );

          state.prepared = prepared;
          pending.set(key, state);
        }

        await sendPreparedParts(
          socket,
          jid,
          message,
          movie,
          quality.info,
          prepared,
          () => {
            whatsappSendAttempted = true;
          }
        );

        // Only mark sent after every part was accepted by sendMessage.
        await updateMovieDeliveryTask(
          taskId,
          "sent"
        );

        // Set this immediately. Later cleanup/notification failures
        // must never change a successfully sent task to failed.
        taskMarkedSent = true;

        pending.delete(key);

        try {
          await cleanupPrepared(prepared);
        } catch (cleanupError) {
          console.error(
            "CineSubz sent-file cleanup failed:",
            cleanupError
          );
        }

        try {
          await socket.sendMessage(
            jid,
            {
              text:
                "✅ *Movie Review delivery completed.*"
            },
            {
              quoted: message
            }
          );
        } catch (notificationError) {
          console.error(
            "CineSubz completion notification failed:",
            notificationError
          );
        }
      } catch (error) {
        console.error(
          "CineSubz review delivery failed:",
          error
        );

        // Once a WhatsApp send has been attempted, its outcome can be
        // uncertain. Do not mark the task failed or permit a blind retry.
        if (whatsappSendAttempted || taskMarkedSent) {
          state.stage = "delivering";
          state.expiresAt = Date.now() + STATE_TTL;

          pending.set(key, state);

          try {
            await socket.sendMessage(
              jid,
              {
                text:
                  "⚠️ *Delivery status is uncertain.*\n" +
                  "A WhatsApp send was attempted, but its final result " +
                  "could not be confirmed. To prevent duplicate files, " +
                  "automatic retry has been disabled for this delivery."
              },
              {
                quoted: message
              }
            );
          } catch (notificationError) {
            console.error(
              "Could not send uncertain-delivery notification:",
              notificationError
            );
          }

          return;
        }

        // No WhatsApp file send was attempted, so this task can safely
        // be marked failed and the user may select the quality again.
        if (taskId) {
          try {
            await updateMovieDeliveryTask(
              taskId,
              "failed",
              error instanceof Error
                ? error.message.slice(0, 500)
                : "Delivery preparation failed"
            );
          } catch (updateError) {
            console.error(
              "Could not update failed delivery task:",
              updateError
            );
          }
        }

        state.stage = "qualities";
        state.expiresAt = Date.now() + STATE_TTL;

        pending.set(key, state);

        try {
          await socket.sendMessage(
            jid,
            {
              text: state.prepared
                ? (
                    "❌ Delivery preparation failed before sending. " +
                    "The prepared review files are being kept temporarily. " +
                    "Reply to the movie details message with the quality " +
                    "number to try again."
                  )
                : (
                    "❌ Review file preparation failed. " +
                    "Please try selecting the quality again later."
                  )
            },
            {
              quoted: message
            }
          );
        } catch (notificationError) {
          console.error(
            "Could not send delivery failure notification:",
            notificationError
          );
        }
      }
    })();

    activeDeliveryTasks.add(deliveryTask);

    void deliveryTask.then(
      () => {
        activeDeliveryTasks.delete(deliveryTask);
      },
      error => {
        activeDeliveryTasks.delete(deliveryTask);

        console.error(
          "Background CineSubz delivery task failed:",
          error
        );
      }
    );

    return true;
  }

  return false;
}
