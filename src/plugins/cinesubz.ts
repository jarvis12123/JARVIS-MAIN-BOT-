import type {
  WASocket,
  WAMessage
} from "@whiskeysockets/baileys";

import { Buffer } from "node:buffer";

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
const MAX_REVIEW_FILE_BYTES = 100 * 1024 * 1024;

type Movie = {
  title: string;
  url: string;
  type?: string;
  image?: string;
  rating?: string;
  badge?: string;
};

type MovieInfo = NonNullable<CineSubzInfoResponse["data"]>;

type PendingState = {
  replyTo: string;
  expiresAt: number;
  stage: "results" | "qualities" | "delivering";
  movies?: Movie[];
  selectedMovie?: Movie;
  info?: MovieInfo;
};

type DownloadAsset = {
  url: string;
  name: string;
  size?: string;
};

const pending = new Map<string, PendingState>();

function stateKey(chat: string, sender: string): string {
  return JSON.stringify([chat, sender]);
}

function cleanExpiredStates(): void {
  const now = Date.now();

  for (const [key, state] of pending.entries()) {
    if (state.expiresAt <= now) pending.delete(key);
  }
}

function isCineSubzUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      (url.hostname === "cinesubz.net" ||
        url.hostname.endsWith(".cinesubz.net")) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function getQuotedMessageId(message: WAMessage): string | undefined {
  return message.message?.extendedTextMessage?.contextInfo?.stanzaId
    ?? message.message?.imageMessage?.contextInfo?.stanzaId
    ?? undefined;
}

function getText(message: WAMessage): string {
  return (
    message.message?.conversation ??
    message.message?.extendedTextMessage?.text ??
    ""
  ).trim();
}

function extractYear(movie: Movie, info?: MovieInfo): string {
  const infoYear = info?.year;
  if (infoYear) return String(infoYear);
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
    "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>"
  ].join("\n");
}

function formatMovieInfo(movie: Movie, info: MovieInfo): string {
  const qualities = (info.downloadLinks ?? []).slice(0, MAX_QUALITIES);
  const genres = info.genres?.slice(0, 8).join(", ") || "N/A";
  const rating = info.imdbRating ?? info.rating ?? movie.rating ?? "N/A";
  const votes = info.imdbVotes ?? info.votes ?? "N/A";
  const description = (info.description || "No synopsis available.")
    .replace(/\s+/g, " ")
    .slice(0, 240);

  const lines = [
    "「🎬 𝑴𝑶𝑽𝑰𝑬 𝑹𝑬𝑽𝑰𝑬𝑾」",
    "",
    `🎞️ *Title:* ${info.title || movie.title}`,
    `🌐 *Subtitle:* ${info.subtitleBy || "N/A"}`,
    `📅 *Year:* ${info.year || extractYear(movie)}`,
    `⭐ *IMDb:* ${rating} (${votes} votes)`,
    `⏱️ *Runtime:* ${info.duration || "N/A"}`,
    `🏷️ *Genres:* ${genres}`,
    "",
    "📖 *Synopsis*",
    description,
    "",
    "🎥 *Available Review Files*",
    ...qualities.map((item, index) => `${index + 1}➢ ${item.info}`),
    "",
    qualities.length
      ? "📌 *Reply with the quality number to receive the review file.*"
      : "No review files are available for this title.",
    "",
    "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>"
  ];

  // WhatsApp image captions have a strict practical size limit.
  let caption = lines.join("\n");
  if (caption.length > 1000) {
    const shortened = description.slice(0, 110);
    const index = lines.indexOf(description);
    if (index >= 0) lines[index] = `${shortened}…`;
    caption = lines.join("\n");
  }
  return caption.slice(0, 1024);
}

function validateMovies(result: CineSubzSearchResponse): Movie[] {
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

function validateMovieInfo(result: CineSubzInfoResponse): MovieInfo {
  if (result.success !== true || !result.data) {
    throw new Error("Movie review details are unavailable");
  }

  const downloadLinks = (result.data.downloadLinks ?? [])
    .filter(item =>
      typeof item.link === "string" &&
      typeof item.info === "string" &&
      isCineSubzUrl(item.link)
    )
    .slice(0, MAX_QUALITIES);

  return { ...result.data, downloadLinks };
}

function getDirectDownloadAsset(
  result: CineSubzDownloadResponse
): DownloadAsset {
  if (result.success !== true || result.data?.success !== true) {
    throw new Error("Review file download could not be prepared");
  }

  const direct = result.data.dl_links?.find(
    item =>
      typeof item.type === "string" &&
      item.type.toLowerCase() === "direct"
  );

  if (!direct?.url) {
    throw new Error("No direct review file URL was returned");
  }

  const url = new URL(direct.url);
  const trustedHost =
    url.hostname.endsWith(".r2.dev") ||
    url.hostname === "r2.dev" ||
    url.hostname.endsWith(".r2.cloudflarestorage.com");

  if (url.protocol !== "https:" || !trustedHost || url.username || url.password) {
    throw new Error("The review file URL is not from an approved storage host");
  }

  const rawName = result.data.name || "NEXORA-Movie-Review.pdf";
  const name = rawName
    .replace(/[\/\\]/g, "_")
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .slice(0, 120);

  return {
    url: url.toString(),
    name,
    size: result.data.size
  };
}

async function downloadReviewFile(asset: DownloadAsset): Promise<{
  data: Buffer;
  mimetype: string;
}> {
  const response = await fetch(asset.url, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
    cache: "no-store"
  });

  if (!response.ok) {
    throw new Error(`Review file server returned HTTP ${response.status}`);
  }

  const declaredSize = Number(response.headers.get("content-length") || "0");
  if (declaredSize > MAX_REVIEW_FILE_BYTES) {
    throw new Error("Review file is larger than the 100 MB delivery limit");
  }

  const data = Buffer.from(await response.arrayBuffer());
  if (data.length === 0) throw new Error("The review file is empty");
  if (data.length > MAX_REVIEW_FILE_BYTES) {
    throw new Error("Review file is larger than the 100 MB delivery limit");
  }

  const contentType = response.headers.get("content-type")
    ?.split(";")[0]
    ?.trim();

  const mimetype =
    contentType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(contentType)
      ? contentType
      : "application/octet-stream";

  return { data, mimetype };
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
      const parsed = new URL(imageUrl);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
        throw new Error("Invalid poster URL");
      }

      const response = await fetch(parsed, {
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
        cache: "no-store"
      });

      if (!response.ok) throw new Error("Poster image unavailable");

      const length = Number(response.headers.get("content-length") || "0");
      if (length > 8 * 1024 * 1024) throw new Error("Poster image too large");

      const image = Buffer.from(await response.arrayBuffer());
      if (!image.length || image.length > 8 * 1024 * 1024) {
        throw new Error("Invalid poster image size");
      }

      const sent = await socket.sendMessage(
        jid,
        { image, caption },
        { quoted: message }
      );

      if (sent?.key?.id) return sent;
    } catch (error) {
      console.warn("CineSubz poster could not be loaded:", error);
    }
  }

  const sent = await socket.sendMessage(
    jid,
    { text: caption },
    { quoted: message }
  );

  if (!sent?.key?.id) {
    throw new Error("Could not register movie review details message");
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
      { text: "🎬 Usage: .cinesubz <movie name>" },
      { quoted: message }
    );
    return;
  }

  cleanExpiredStates();
  const key = stateKey(jid, sender);

  try {
    const result = await cinesubzSearch(query);
    const movies = validateMovies(result);

    if (movies.length === 0) {
      pending.delete(key);
      await socket.sendMessage(
        jid,
        { text: "❌ No CineSubz review results found." },
        { quoted: message }
      );
      return;
    }

    const sent = await socket.sendMessage(
      jid,
      { text: formatMovieResults(movies) },
      { quoted: message }
    );

    if (!sent?.key?.id) {
      throw new Error("Could not register CineSubz search message");
    }

    pending.set(key, {
      replyTo: sent.key.id,
      expiresAt: Date.now() + STATE_TTL,
      stage: "results",
      movies
    });
  } catch (error) {
    console.error("CineSubz search failed:", error);
    await socket.sendMessage(
      jid,
      { text: "❌ CineSubz search failed. Please try again later." },
      { quoted: message }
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

  if (!state || state.expiresAt <= Date.now()) return false;

  const quotedId = getQuotedMessageId(message);
  if (!quotedId || quotedId !== state.replyTo) return false;

  const answer = getText(message);
  if (!/^\d{1,2}$/.test(answer)) return false;

  const selected = Number(answer);

  if (state.stage === "results") {
    const movie = state.movies?.[selected - 1];
    if (!movie || !isCineSubzUrl(movie.url)) return false;

    try {
      const info = validateMovieInfo(await cinesubzInfo(movie.url));
      const sent = await sendPosterDetails(
        socket, jid, message, movie, info
      );

      state.stage = "qualities";
      state.replyTo = sent.key.id!;
      state.info = info;
      state.selectedMovie = movie;
      state.movies = undefined;
      state.expiresAt = Date.now() + STATE_TTL;
      pending.set(key, state);
    } catch (error) {
      console.error("CineSubz review details failed:", error);
      await socket.sendMessage(
        jid,
        { text: "❌ Could not load the movie review details." },
        { quoted: message }
      );
    }
    return true;
  }

  if (state.stage === "qualities") {
    const movie = state.selectedMovie;
    const quality = state.info?.downloadLinks?.[selected - 1];

    if (!movie || !quality || !isCineSubzUrl(quality.link)) return false;

    // Lock this user/chat selection before the first await to prevent duplicate sends.
    state.stage = "delivering";
    pending.set(key, state);

    let taskId: string | undefined;

    try {
      const created = await createMovieDeliveryTask({
        movie_url: movie.url,
        quality_url: quality.link,
        recipient_jid: jid,
        quality: quality.info
      });

      taskId = created.task_id;

      const claimed = await claimMovieDeliveryTask(taskId);
      if (
        claimed.recipient_jid !== jid ||
        claimed.source_url !== quality.link
      ) {
        throw new Error("Delivery task verification failed");
      }

      await updateMovieDeliveryTask(taskId, "sending");

      const resolved = await cinesubzDownload(quality.link);
      const asset = getDirectDownloadAsset(resolved);
      const file = await downloadReviewFile(asset);

      await socket.sendMessage(
        jid,
        {
          document: file.data,
          mimetype: file.mimetype,
          fileName: asset.name,
          caption: [
            "「𝑁𝐸𝑋𝑂𝑅𝐴 𝑀𝑂𝑉𝐼𝐸 𝑅𝐸𝑉𝐼𝐸𝑊」",
            "",
            `🎬 ${state.info?.title || movie.title}`,
            `🎥 ${quality.info}`,
            asset.size ? `📦 ${asset.size}` : "",
            "",
            "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>"
          ].filter(Boolean).join("\n")
        },
        { quoted: message }
      );

      await updateMovieDeliveryTask(taskId, "sent");
      pending.delete(key);
    } catch (error) {
      console.error("CineSubz review delivery failed:", error);

      if (taskId) {
        try {
          await updateMovieDeliveryTask(
            taskId,
            "failed",
            error instanceof Error ? error.message : "Delivery failed"
          );
        } catch (updateError) {
          console.error("Could not update failed delivery task:", updateError);
        }
      }

      state.stage = "qualities";
      state.expiresAt = Date.now() + STATE_TTL;
      pending.set(key, state);

      await socket.sendMessage(
        jid,
        {
          text: "❌ Review file delivery failed. Please try selecting the quality again later."
        },
        { quoted: message }
      );
    }

    return true;
  }

  return false;
}
