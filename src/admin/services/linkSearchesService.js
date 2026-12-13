import { LinkSearch } from "../../models/LinkSearch.js";
import { User } from "../../models/User.js";
import { escapeRegex } from "../lib/collections.js";
import { resolveRange } from "../lib/dates.js";

const listener = {
  $lookup: {
    from: User.collection.name,
    localField: "user",
    foreignField: "_id",
    pipeline: [{ $project: { name: 1, email: 1, phone: 1 } }],
    as: "listener",
  },
};

export async function listLinkSearches({ page, limit, range, source, outcome, q }) {
  const filter = { createdAt: { $gte: resolveRange(range).start } };
  if (source !== "all") filter.source = source;
  if (outcome !== "all") filter.outcome = outcome;
  const pipeline = [{ $match: filter }, { $sort: { createdAt: -1, _id: -1 } }];

  // The normal live refresh only joins accounts for the visible page.
  // A text search needs to match listener names before counting and paging.
  if (q) {
    const pattern = new RegExp(escapeRegex(q), "i");
    const fields = ["url", "query", "listener.name", "listener.email", "listener.phone"];
    pipeline.push(listener, { $match: { $or: fields.map(field => ({ [field]: pattern })) } });
  }
  pipeline.push({
    $facet: {
      items: [{ $skip: (page - 1) * limit }, { $limit: limit }, ...(q ? [] : [listener])],
      counts: [{ $group: {
        _id: null,
        total: { $sum: 1 },
        identified: { $sum: { $cond: [{ $eq: ["$outcome", "identified"] }, 1, 0] } },
        guests: { $sum: { $cond: [{ $eq: ["$user", null] }, 1, 0] } },
      } }],
    },
  });
  const [result] = await LinkSearch.aggregate(pipeline);
  const { total = 0, identified = 0, guests = 0 } = result.counts[0] ?? {};
  const items = result.items.map(row => {
    const account = row.listener[0];
    return {
      id: String(row._id),
      source: row.source,
      url: row.url,
      query: row.query ?? null,
      outcome: row.outcome,
      createdAt: row.createdAt,
      guest: row.user == null,
      user: account ? {
        id: String(account._id), name: account.name ?? null,
        email: account.email ?? null, phone: account.email ? null : account.phone ?? null,
      } : null,
    };
  });
  return { items, total, identified, guests, page, limit, pages: Math.max(1, Math.ceil(total / limit)) };
}
