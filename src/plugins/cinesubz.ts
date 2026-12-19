
import type {
  WASocket,
  WAMessage
} from "@whiskeysockets/baileys";

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type {
  CommandContext,
  CommandHandler
} from "./types.js";

import {
  cinesubzSearch,
  cinesubzInfo,
  cinesubzDownload,
  type CineSubzInfoResponse,
  type CineSubzSearchResponse,
  type CineSubzDownloadResponse
} from "../worker-api.js";

const MENU_BANNER_PATH = resolve(
  process.cwd(),
  "assets",
  "jarvis-menu-banner.png"
);

const MAX_RESULTS = 8;
const MAX_QUALITIES = 10;
const STATE_TTL = 10 * 60 * 1000;

type Movie = {
  title: string;
  url: string;
  type?: string;
  image?: string;
  rating?: string;
  badge?: string;
};

type MovieInfo = NonNullable<
  CineSubzInfoResponse["data"]
>;

type PendingState = {
  replyTo: string;
  expiresAt: number;
  stage: "results" | "qualities";
  movies?: Movie[];
  info?: MovieInfo;
};

const pending = new Map<string, PendingState>();

function stateKey(chat: string, sender: string): string {
  return `${chat}:${sender}`;
}

function cleanExpiredStates(): void {
  const now = Date.now();

  for (const [key, state] of pending.entries()) {
    if (state.expiresAt <= now) {
      pending.delete(key);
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
      )
    );
  } catch {
    return false;
  }
}

function getQuotedMessageId(
  message: WAMessage
): string | undefined {
  return (
    message.message?.extendedTextMessage
      ?.contextInfo?.stanzaId ?? undefined
  );
}

function getText(message: WAMessage): string {
  return (
    message.message?.conversation ??
    message.message?.extendedTextMessage?.text ??
    ""
  ).trim();
}

function formatMovieResults(movies: Movie[]): string {
  return [
    "╭─「 🎬 𝗖𝗜𝗡𝗘𝗦𝗨𝗕𝗭 𝗦𝗘𝗔𝗥𝗖𝗛 」",
    "│",
    ...movies.map((movie, index) =>
      `├─ ${index + 1}. ${movie.title}`
    ),
    "│",
    "╰───────────────────────────●●►",
    "",
    "💡 Reply to this message with a movie number.",
    "",
    "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>"
  ].join("\n");
}

function formatMovieInfo(info: MovieInfo): string {
  const genres = info.genres?.join(", ") || "N/A";

  const description = info.description
    ? info.description.slice(0, 700)
    : "No description available.";

  const qualities = (info.downloadLinks ?? [])
    .slice(0, MAX_QUALITIES);

  return [
    "╭─「 🎬 𝗠𝗢𝗩𝗜𝗘 𝗗𝗘𝗧𝗔𝗜𝗟𝗦 」",
    "│",
    `├─ 🎞️ Title: ${info.title || "N/A"}`,
    `├─ 📅 Year: ${info.year || "N/A"}`,
    `├─ ⭐ IMDb: ${info.imdbId || "N/A"}`,
    `├─ 🎥 Quality: ${info.quality || "N/A"}`,
    `├─ ⏱️ Duration: ${info.duration || "N/A"}`,
    `├─ 🌍 Country: ${info.country || "N/A"}`,
    `├─ 🎬 Director: ${info.director || "N/A"}`,
    `├─ 📝 Subtitles: ${info.subtitleBy || "N/A"}`,
    `├─ 🏷️ Genres: ${genres}`,
    "│",
    "├─ 📖 Description:",
    description,
    "│",
    "╰───────────────────────────●●►",
    "",
    qualities.length
      ? "Reply to this message with a quality number."
      : "No quality options are available.",
    "",
    ...qualities.map((item, index) =>
      `${index + 1}. ${item.info}`
    ),
    "",
    "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>"
  ].join("\n");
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
    throw new Error("Movie details are unavailable");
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

function getDirectDownloadUrl(
  result: CineSubzDownloadResponse
): string {
  if (
    result.success !== true ||
    result.data?.success !== true
  ) {
    throw new Error("CineSubz download resolution failed");
  }

  const direct = result.data.dl_links?.find(
    item =>
      typeof item.type === "string" &&
      item.type.toLowerCase() === "direct"
  );

  if (!direct?.url) {
    throw new Error("No direct download link was returned");
  }

  const url = new URL(direct.url);

  if (url.protocol !== "https:") {
    throw new Error("Invalid download URL");
  }

  return url.toString();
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
        {
          text: "❌ No CineSubz results found."
        },
        { quoted: message }
      );

      return;
    }

    const banner = await readFile(MENU_BANNER_PATH);

    const sent = await socket.sendMessage(
      jid,
      {
        image: banner,
        caption: formatMovieResults(movies)
      },
      { quoted: message }
    );

    if (!sent?.key?.id) {
      throw new Error("Could not register search message");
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
      {
        text: "❌ CineSubz search failed. Please try again later."
      },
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

  if (!state || state.expiresAt <= Date.now()) {
    return false;
  }

  const quotedId = getQuotedMessageId(message);

  if (!quotedId || quotedId !== state.replyTo) {
    return false;
  }

  const answer = getText(message);

  if (!/^\d{1,2}$/.test(answer)) {
    return false;
  }

  const selected = Number(answer);

  if (state.stage === "results") {
    const movie = state.movies?.[selected - 1];

    if (!movie || !isCineSubzUrl(movie.url)) {
      return false;
    }

    try {
      const result = await cinesubzInfo(movie.url);
      const info = validateMovieInfo(result);

      const sent = await socket.sendMessage(
        jid,
        {
          text: formatMovieInfo(info)
        },
        { quoted: message }
      );

      if (!sent?.key?.id) {
        throw new Error("Could not register movie details message");
      }

      state.stage = "qualities";
      state.replyTo = sent.key.id;
      state.info = info;
      state.movies = undefined;
      state.expiresAt = Date.now() + STATE_TTL;

      pending.set(key, state);

    } catch (error) {
      console.error("CineSubz details failed:", error);

      await socket.sendMessage(
        jid,
        {
          text: "❌ Could not load movie details."
        },
        { quoted: message }
      );
    }

    return true;
  }

  if (state.stage === "qualities") {
    const quality = state.info?.downloadLinks?.[
      selected - 1
    ];

    if (!quality || !isCineSubzUrl(quality.link)) {
      return false;
    }

    try {
      const result = await cinesubzDownload(quality.link);
      const directUrl = getDirectDownloadUrl(result);

      await socket.sendMessage(
        jid,
        {
          text: [
            "╭─「 🎬 𝗗𝗢𝗪𝗡𝗟𝗢𝗔𝗗 𝗥𝗘𝗔𝗗𝗬 」",
            "│",
            `├─ ${quality.info}`,
            `├─ ${directUrl}`,
            "│",
            "╰───────────────────────────●●►"
          ].join("\n")
        },
        { quoted: message }
      );

      pending.delete(key);

    } catch (error) {
      console.error(
        "CineSubz download resolution failed:",
        error
      );

      await socket.sendMessage(
        jid,
        {
          text: "❌ Could not prepare this download. Please try again later."
        },
        { quoted: message }
      );
    }

    return true;
  }

  return false;
}
