import { z } from "zod";
import { LINK_OUTCOMES, LINK_SOURCES } from "../models/LinkSearch.js";

// Accept only the canonical links returned by the music resolver. In
// particular, never save arbitrary pasted text, share parameters or fragments.
const canonical = {
  youtube: /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/,
  instagram: /^https:\/\/www\.instagram\.com\/(?:(?:reel|p|tv)\/[\w-]+\/|reels\/audio\/\d+\/|share\/(?:reel\/)?[\w-]+\/?)$/,
  spotify: /^https:\/\/(?:open\.spotify\.com\/track\/[a-zA-Z0-9]{22}|(?:spotify\.link|spotify\.app\.link|spoti\.fi)\/[\w-]+\/?)$/,
};

export const recordLinkSearchSchema = z.object({
  body: z.object({
    source: z.enum(LINK_SOURCES),
    url: z.string().trim().max(2048),
    outcome: z.enum(LINK_OUTCOMES),
    query: z.string().trim().min(1).max(200).optional(),
  }).strict().refine(({ source, url }) => canonical[source].test(url))
    .refine(({ outcome, query }) => (outcome === "identified") === Boolean(query)),
  query: z.object({}).strict(),
  params: z.object({}).strict(),
});

export const listLinkSearchesSchema = z.object({
  query: z.object({
    page: z.coerce.number().int().min(1).max(100000).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(20),
    range: z.enum(["7d", "30d", "90d", "all"]).default("all"),
    source: z.enum(["all", ...LINK_SOURCES]).default("all"),
    outcome: z.enum(["all", ...LINK_OUTCOMES]).default("all"),
    q: z.string().trim().max(200).default(""),
  }).strict(),
});
