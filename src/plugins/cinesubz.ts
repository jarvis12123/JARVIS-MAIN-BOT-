
import type { WASocket, WAMessage } from "@whiskeysockets/baileys";
import type { CommandContext, CommandHandler } from "./types.js";

const API_BASE = (
  process.env.MOCHI_API_BASE?.trim() ||
  "https://mochi-apis.koyeb.app"
).replace(/\/+$/, "");

const API_KEY = process.env.MOCHI_API_KEY?.trim();

const MENU_BANNER = "jarvis-menu-banner.png";
const MAX_RESULTS = 8;
const STATE_TTL = 10 * 60 * 1000;

type Movie = {
  title: string;
  url: string;
  type?: string;
  image?: string;
  rating?: string;
  badge?: string;
};

type SearchResponse = {
  success?: boolean;
  data?: {
    movies?: Movie[];
  };
};

type DownloadLink = {
  link: string;
  info: string;
};

type MovieInfo = {
  title?: string;
  year?: string | number;
  imdbId?: string;
  quality?: string;
  duration?: string;
  country?: string;
  director?: string;
  subtitleBy?: string;
  poster?: string;
  genres?: string[];
  description?: string;
  downloadLinks?: DownloadLink[];
};

type InfoResponse = {
  success?: boolean;
  data?: MovieInfo;
};

type PendingState = {
  owner: string;
  chat: string;
  replyTo: string;
  expiresAt: number;
  stage: "results" | "qualities";
  movies?: Movie[];
  movie?: Movie;
  info?: MovieInfo;
};

const pending = new Map<string, PendingState>();

function stateKey(chat: string, owner: string): string {
  return `${chat}:${owner}`;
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
      (url.hostname === "cinesubz.net" ||
        url.hostname.endsWith(".cinesubz.net"))
    );
  } catch {
    return false;
  }
}

function getQuotedMessageId(message: WAMessage): string | undefined {
  return message.message?.extendedTextMessage
    ?.contextInfo?.stanzaId;
}

function getText(message: WAMessage): string {
  return (
    message.message?.conversation ??
    message.message?.extendedTextMessage?.text ??
    ""
  ).trim();
}

function formatMovieResults(movies: Movie[]): string {
  const lines = [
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
  ];

  return lines.join("\n");
}

function formatMovieInfo(info: MovieInfo): string {
  const genres = info.genres?.join(", ") || "N/A";

  const description = info.description
    ? info.description.slice(0, 700)
    : "No description available.";

  const qualities = info.downloadLinks ?? [];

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
    ...qualities.slice(0, 10).map((item, index) =>
      `${index + 1}. ${item.info}`
    ),
    "",
    "> ©𝙿𝙾𝚆𝙴𝚁𝙴𝙳 𝙱𝚈  𝑁𝐸𝑋𝑂𝑅𝐴 𝐷𝑒𝑣. </>"
  ].join("\n");
}

async function apiGet<T>(path: string): Promise<T> {
  if (!API_KEY) {
    throw new Error("MOCHI_API_KEY is not configured");
  }

  const response = await fetch(`${API_BASE}${path}`, {
    method: "GET",
    headers: {
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(25_000)
  });

  if (!response.ok) {
    throw new Error(`CineSubz API error (${response.status})`);
  }

  return await response.json() as T;
}

async function searchMovies(query: string): Promise<Movie[]> {
  const params = new URLSearchParams({
    q: query,
    filter: "all",
    api_key: API_KEY!
  });

  const result = await apiGet<SearchResponse>(
    `/api/movie/cinesubz/search?${params.toString()}`
  );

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

async function getMovieInfo(movie: Movie): Promise<MovieInfo> {
  if (!isCineSubzUrl(movie.url)) {
    throw new Error("Invalid movie URL");
  }

  const params = new URLSearchParams({
    url: movie.url,
    api_key: API_KEY!
  });

  const result = await apiGet<InfoResponse>(
    `/api/movie/cinesubz/info?${params.toString()}`
  );

  if (result.success !== true || !result.data) {
    throw new Error("Movie details are unavailable");
  }

  return {
    ...result.data,
    downloadLinks: (result.data.downloadLinks ?? [])
      .filter(item =>
        typeof item.link === "string" &&
        typeof item.info === "string" &&
        isCineSubzUrl(item.link)
      )
      .slice(0, 10)
  };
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
    await socket.sendMessage(jid, {
      text: "🎬 Usage: .cinesubz <movie name>"
    }, {
      quoted: message
    });

    return;
  }

  cleanExpiredStates();

  try {
    const movies = await searchMovies(query);

    if (movies.length === 0) {
      await socket.sendMessage(jid, {
        text: "❌ No CineSubz results found."
      }, {
        quoted: message
      });

      return;
    }

    const sent = await socket.sendMessage(jid, {
      image: {
        url: `${process.env.BOT_ASSET_BASE_URL || ""}/${MENU_BANNER}`
      },
      caption: formatMovieResults(movies)
    }, {
      quoted: message
    });

    if (!sent?.key?.id) {
      throw new Error("Could not register search message");
    }

    pending.set(stateKey(jid, sender), {
      owner: sender,
      chat: jid,
      replyTo: sent.key.id,
      expiresAt: Date.now() + STATE_TTL,
      stage: "results",
      movies
    });
  } catch (error) {
    console.error("CineSubz search failed:", error);

    await socket.sendMessage(jid, {
      text: "❌ CineSubz search failed. Please try again later."
    }, {
      quoted: message
    });
  }
};

export async function handleCineSubzReply(
  socket: WASocket,
  message: WAMessage,
  jid: string,
  sender: string
): Promise<boolean> {
  cleanExpiredStates();

  const state = pending.get(stateKey(jid, sender));

  if (!state || state.expiresAt <= Date.now()) {
    return false;
  }

  const quotedId = getQuotedMessageId(message);

  // Only accept replies to the exact bot message
  // created for this user's current selection.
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

    if (!movie) {
      return false;
    }

    try {
      const info = await getMovieInfo(movie);

      const sent = await socket.sendMessage(jid, {
        image: movie.image
          ? { url: movie.image }
          : undefined,
        text: formatMovieInfo(info)
      }, {
        quoted: message
      });

      if (!sent?.key?.id) {
        throw new Error("Could not register details message");
      }

      state.stage = "qualities";
      state.replyTo = sent.key.id;
      state.movie = movie;
      state.info = info;
      state.movies = undefined;
      state.expiresAt = Date.now() + STATE_TTL;

      pending.set(stateKey(jid, sender), state);
    } catch (error) {
      console.error("CineSubz details failed:", error);

      await socket.sendMessage(jid, {
        text: "❌ Could not load movie details."
      }, {
        quoted: message
      });
    }

    return true;
  }

  if (state.stage === "qualities") {
    const quality = state.info?.downloadLinks?.[selected - 1];

    if (!quality || !isCineSubzUrl(quality.link)) {
      return false;
    }

    // This stage displays the selected quality page.
    // File delivery is handled separately by the secured
    // Main Bot worker queue integration.
    await socket.sendMessage(jid, {
      text: [
        "╭─「 🎬 𝗤𝗨𝗔𝗟𝗜𝗧𝗬 𝗦𝗘𝗟𝗘𝗖𝗧𝗘𝗗 」",
        "│",
        `├─ ${quality.info}`,
        `├─ ${quality.link}`,
        "│",
        "╰───────────────────────────●●►"
      ].join("\n")
    }, {
      quoted: message
    });

    pending.delete(stateKey(jid, sender));
    return true;
  }

  return false;
}
