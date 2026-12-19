import { type EmojiRegistry, emojiRegistry } from "@colibri-social/emoji";
import type { social } from "@colibri-social/lexicons";
import { PdsClient, XrpcError } from "@colibri-social/space";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { AppContext } from "./context.js";

type EmojiView = social.colibri.beta.emoji.defs.EmojiView;
type PackView = social.colibri.beta.emoji.defs.PackView;
export type CatalogView = social.colibri.beta.emoji.defs.CatalogView;

export type EmojiRecordChange = {
	owner: string;
	collection: string;
	rkey: string;
	cid?: string | null;
	value: Record<string, unknown> | null;
};

const BACKFILL_PAGE = 100;
const BACKFILL_PAGES_MAX = 20;
const ABSENT_TTL_MS = 60_000;
const BACKFILL_STALE_MS = 60 * 60 * 1000;
const REFRESH_RETRY_MS = 15 * 60 * 1000;

export const emojiUri = (owner: string, collection: string, rkey: string) => {
	return `at://${owner}/${collection}/${rkey}`;
};

export const parseEmojiUri = (
	uri: string,
): { owner: string; collection: string; rkey: string } | null => {
	if (!uri.startsWith("at://")) return null;

	const [owner, collection, rkey] = uri.slice(5).split("/");

	if (!owner || !collection || !rkey) return null;

	return { owner, collection, rkey };
};

type RecordKey = { owner: string; collection: string; rkey: string };

const itemKey = ({ tables }: AppContext["database"], key: RecordKey) => {
	return and(
		eq(tables.emojiItems.owner, key.owner),
		eq(tables.emojiItems.collection, key.collection),
		eq(tables.emojiItems.rkey, key.rkey),
	);
};

const packKey = ({ tables }: AppContext["database"], key: RecordKey) => {
	return and(
		eq(tables.emojiPacks.owner, key.owner),
		eq(tables.emojiPacks.collection, key.collection),
		eq(tables.emojiPacks.rkey, key.rkey),
	);
};

const membershipKey = ({ tables }: AppContext["database"], key: RecordKey) => {
	return and(
		eq(tables.emojiPackItems.owner, key.owner),
		eq(tables.emojiPackItems.collection, key.collection),
		eq(tables.emojiPackItems.rkey, key.rkey),
	);
};

type Tables = AppContext["database"]["tables"];
type EmojiItemInsert = Tables["emojiItems"]["$inferInsert"];
type EmojiPackInsert = Tables["emojiPacks"]["$inferInsert"];
type EmojiMembershipInsert = Tables["emojiPackItems"]["$inferInsert"];

type EmojiWrite = { key: RecordKey } & (
	| { kind: "item"; row: EmojiItemInsert | null }
	| { kind: "pack"; row: EmojiPackInsert | null }
	| { kind: "membership"; row: EmojiMembershipInsert | null }
);

const emojiWriteOf = (
	change: EmojiRecordChange,
	registry: EmojiRegistry,
	indexedAt: string,
): EmojiWrite | null => {
	const owned = registry.forCollection(change.collection);

	if (!owned) return null;

	const key = { owner: change.owner, collection: change.collection, rkey: change.rkey };
	const uri = emojiUri(change.owner, change.collection, change.rkey);
	const { provider, kind } = owned;

	if (kind === "item") {
		const parsed = change.value ? provider.parseItem(change.value) : null;

		if (!parsed || !change.value) return { kind, key, row: null };

		return {
			kind,
			key,
			row: {
				...key,
				provider: provider.id,
				uri,
				cid: change.cid ?? null,
				name: parsed.name,
				value: change.value,
				indexedAt,
			},
		};
	}

	if (kind === "pack") {
		const parsed = change.value ? provider.parsePack?.(change.value) : null;

		if (!parsed || !change.value) return { kind, key, row: null };

		return {
			kind,
			key,
			row: {
				...key,
				provider: provider.id,
				uri,
				cid: change.cid ?? null,
				value: change.value,
				indexedAt,
			},
		};
	}

	const parsed = change.value ? provider.parseMembership?.(change.value) : null;

	if (!parsed) return { kind: "membership", key, row: null };

	return {
		kind: "membership",
		key,
		row: {
			...key,
			provider: provider.id,
			pack: parsed.pack,
			subject: parsed.subject,
			createdAt: parsed.createdAt || indexedAt,
		},
	};
};

const incoming = (column: { name: string }) => {
	return sql`excluded.${sql.identifier(column.name)}`;
};

const applyEmojiWrites = async (
	database: AppContext["database"],
	writes: readonly EmojiWrite[],
): Promise<void> => {
	const { db, tables } = database;
	const latest = new Map<string, EmojiWrite>();

	for (const write of writes) {
		latest.set(`${write.key.owner} ${write.key.collection} ${write.key.rkey}`, write);
	}

	const items: EmojiItemInsert[] = [];
	const packs: EmojiPackInsert[] = [];
	const memberships: EmojiMembershipInsert[] = [];

	for (const write of latest.values()) {
		if (write.kind === "item") {
			if (write.row) items.push(write.row);
			else await db.delete(tables.emojiItems).where(itemKey(database, write.key));
		} else if (write.kind === "pack") {
			if (write.row) packs.push(write.row);
			else await db.delete(tables.emojiPacks).where(packKey(database, write.key));
		} else if (write.row) {
			memberships.push(write.row);
		} else {
			await db.delete(tables.emojiPackItems).where(membershipKey(database, write.key));
		}
	}

	if (items.length > 0) {
		await db
			.insert(tables.emojiItems)
			.values(items)
			.onConflictDoUpdate({
				target: [tables.emojiItems.owner, tables.emojiItems.collection, tables.emojiItems.rkey],
				set: {
					provider: incoming(tables.emojiItems.provider),
					uri: incoming(tables.emojiItems.uri),
					cid: incoming(tables.emojiItems.cid),
					name: incoming(tables.emojiItems.name),
					value: incoming(tables.emojiItems.value),
					indexedAt: incoming(tables.emojiItems.indexedAt),
				},
			});
	}

	if (packs.length > 0) {
		await db
			.insert(tables.emojiPacks)
			.values(packs)
			.onConflictDoUpdate({
				target: [tables.emojiPacks.owner, tables.emojiPacks.collection, tables.emojiPacks.rkey],
				set: {
					provider: incoming(tables.emojiPacks.provider),
					uri: incoming(tables.emojiPacks.uri),
					cid: incoming(tables.emojiPacks.cid),
					value: incoming(tables.emojiPacks.value),
					indexedAt: incoming(tables.emojiPacks.indexedAt),
				},
			});
	}

	if (memberships.length > 0) {
		await db
			.insert(tables.emojiPackItems)
			.values(memberships)
			.onConflictDoUpdate({
				target: [
					tables.emojiPackItems.owner,
					tables.emojiPackItems.collection,
					tables.emojiPackItems.rkey,
				],
				set: {
					provider: incoming(tables.emojiPackItems.provider),
					pack: incoming(tables.emojiPackItems.pack),
					subject: incoming(tables.emojiPackItems.subject),
					createdAt: incoming(tables.emojiPackItems.createdAt),
				},
			});
	}
};

export const applyEmojiChange = async (
	ctx: AppContext,
	change: EmojiRecordChange,
	registry: EmojiRegistry = emojiRegistry,
): Promise<boolean> => {
	const write = emojiWriteOf(change, registry, new Date().toISOString());

	if (!write) return false;

	await applyEmojiWrites(ctx.database, [write]);

	return true;
};

export const isEmojiTracked = async (ctx: AppContext, owner: string): Promise<boolean> => {
	const [row] = await ctx.database.db
		.select({ owner: ctx.database.tables.emojiBackfills.owner })
		.from(ctx.database.tables.emojiBackfills)
		.where(eq(ctx.database.tables.emojiBackfills.owner, owner))
		.limit(1);

	return row !== undefined;
};

const isAbsent = (error: unknown): boolean => {
	return error instanceof XrpcError && (error.isNotFound || error.isRepoUnavailable);
};

const listOrEmpty = async (
	pds: PdsClient,
	owner: string,
	collection: string,
	cursor: string | undefined,
) => {
	try {
		return await pds.listPublicRecords<Record<string, unknown>>(owner, collection, {
			limit: BACKFILL_PAGE,
			...(cursor ? { cursor } : {}),
		});
	} catch (error) {
		if (!isAbsent(error)) throw error;

		return { records: [], cursor: undefined };
	}
};

export const backfillEmoji = async (
	ctx: AppContext,
	owner: string,
	registry: EmojiRegistry = emojiRegistry,
	client?: PdsClient,
): Promise<void> => {
	const pds = client ?? (await pdsClientFor(ctx, owner));

	for (const collection of registry.collections) {
		let cursor: string | undefined;

		for (let page = 0; page < BACKFILL_PAGES_MAX; page += 1) {
			const result = await listOrEmpty(pds, owner, collection, cursor);

			const indexedAt = new Date().toISOString();
			const writes: EmojiWrite[] = [];

			for (const record of result.records) {
				const parsed = parseEmojiUri(record.uri);

				if (!parsed) continue;

				const write = emojiWriteOf(
					{ owner, collection, rkey: parsed.rkey, cid: record.cid, value: record.value },
					registry,
					indexedAt,
				);

				if (write) writes.push(write);
			}

			await applyEmojiWrites(ctx.database, writes);

			cursor = result.cursor;

			if (!cursor || result.records.length === 0) break;
		}
	}

	const row = { owner, completedAt: new Date().toISOString() };

	await ctx.database.db
		.insert(ctx.database.tables.emojiBackfills)
		.values(row)
		.onConflictDoUpdate({ target: ctx.database.tables.emojiBackfills.owner, set: row });
};

const refreshRetryAt = new Map<string, number>();
const refreshing = new Set<string>();

export const forgetEmojiRefreshes = () => {
	refreshRetryAt.clear();
	refreshing.clear();
};

export const refreshEmoji = async (
	ctx: AppContext,
	owner: string,
	registry: EmojiRegistry = emojiRegistry,
	now: number = Date.now(),
): Promise<void> => {
	if (refreshing.has(owner) || (refreshRetryAt.get(owner) ?? 0) > now) return;

	refreshing.add(owner);

	try {
		await backfillEmoji(ctx, owner, registry);
		refreshRetryAt.delete(owner);
	} catch (error) {
		refreshRetryAt.set(owner, now + REFRESH_RETRY_MS);

		throw error;
	} finally {
		refreshing.delete(owner);
	}
};

export const pdsClientFor = async (ctx: AppContext, did: string): Promise<PdsClient> => {
	const service = (await ctx.identity.resolveDid(did)).pds;

	if (!service) throw new Error(`${did} has no PDS in its DID document`);

	return new PdsClient({ service });
};

export const isEmojiBackfillStale = async (
	ctx: AppContext,
	owner: string,
	now: number = Date.now(),
): Promise<boolean> => {
	const [row] = await ctx.database.db
		.select({ completedAt: ctx.database.tables.emojiBackfills.completedAt })
		.from(ctx.database.tables.emojiBackfills)
		.where(eq(ctx.database.tables.emojiBackfills.owner, owner))
		.limit(1);

	if (!row) return false;

	return now - new Date(row.completedAt).getTime() > BACKFILL_STALE_MS;
};

export type EmojiClientFor = (owner: string) => Promise<Pick<PdsClient, "getPublicRecord">>;

const absentUntil = new Map<string, number>();

export const forgetAbsentEmoji = () => {
	return absentUntil.clear();
};

export const fetchMissingEmojis = async (
	ctx: AppContext,
	owner: string,
	keys: readonly { collection: string; rkey: string }[],
	clientFor: EmojiClientFor,
	registry: EmojiRegistry = emojiRegistry,
	now: number = Date.now(),
): Promise<EmojiView[]> => {
	const wanted = keys.filter((key) => {
		const until = absentUntil.get(emojiUri(owner, key.collection, key.rkey));

		return until === undefined || until <= now;
	});

	if (wanted.length === 0) return [];

	const client = await clientFor(owner);
	const fetched: { collection: string; rkey: string }[] = [];

	for (const key of wanted) {
		const uri = emojiUri(owner, key.collection, key.rkey);
		let record: { cid?: string; value: Record<string, unknown> };

		try {
			record = await client.getPublicRecord<{ cid?: string; value: Record<string, unknown> }>(
				owner,
				key.collection,
				key.rkey,
			);
		} catch (error) {
			if (!isAbsent(error)) throw error;

			absentUntil.set(uri, now + ABSENT_TTL_MS);

			continue;
		}

		absentUntil.delete(uri);

		await applyEmojiChange(
			ctx,
			{ owner, ...key, cid: record.cid ?? null, value: record.value },
			registry,
		);

		fetched.push(key);
	}

	return loadEmojis(ctx, owner, fetched, registry);
};

export const ensureEmojiTracked = async (
	ctx: AppContext,
	owner: string,
	registry: EmojiRegistry = emojiRegistry,
): Promise<void> => {
	if (await isEmojiTracked(ctx, owner)) return;

	await backfillEmoji(ctx, owner, registry);
};

type ItemRow = {
	uri: string;
	cid: string | null;
	provider: string;
	owner: string;
	value: Record<string, unknown>;
};

const emojiViewOf = (row: ItemRow, registry: EmojiRegistry): EmojiView[] => {
	const parsed = registry.get(row.provider)?.parseItem(row.value);

	if (!parsed) return [];

	return [
		{
			uri: row.uri,
			...(row.cid ? { cid: row.cid } : {}),
			provider: row.provider,
			owner: row.owner,
			...parsed,
		} as EmojiView,
	];
};

export const loadEmojis = async (
	ctx: AppContext,
	owner: string,
	keys: readonly { collection: string; rkey: string }[],
	registry: EmojiRegistry = emojiRegistry,
): Promise<EmojiView[]> => {
	if (keys.length === 0) return [];

	const { db, tables } = ctx.database;

	const rows = await db
		.select()
		.from(tables.emojiItems)
		.where(
			and(
				eq(tables.emojiItems.owner, owner),
				inArray(tables.emojiItems.rkey, [...new Set(keys.map((key) => key.rkey))]),
			),
		);

	const wanted = new Set(keys.map((key) => `${key.collection}/${key.rkey}`));

	return rows
		.filter((row) => wanted.has(`${row.collection}/${row.rkey}`))
		.flatMap((row) => emojiViewOf(row, registry));
};

export const loadCatalog = async (
	ctx: AppContext,
	owner: string,
	registry: EmojiRegistry = emojiRegistry,
): Promise<CatalogView> => {
	const { db, tables } = ctx.database;

	const [itemRows, packRows, membershipRows] = await Promise.all([
		db.select().from(tables.emojiItems).where(eq(tables.emojiItems.owner, owner)),
		db.select().from(tables.emojiPacks).where(eq(tables.emojiPacks.owner, owner)),
		db.select().from(tables.emojiPackItems).where(eq(tables.emojiPackItems.owner, owner)),
	]);

	const emojis = itemRows
		.flatMap((row) => emojiViewOf(row, registry))
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));

	const known = new Set<string>(emojis.map((emoji) => emoji.uri));

	const memberships = [...membershipRows].sort(
		(a, b) => a.createdAt.localeCompare(b.createdAt) || a.rkey.localeCompare(b.rkey),
	);

	const packs = packRows
		.flatMap((row): PackView[] => {
			const parsed = registry.get(row.provider)?.parsePack?.(row.value);

			if (!parsed) return [];

			const members = [
				...new Set(
					memberships
						.filter((entry) => entry.pack === row.uri && known.has(entry.subject))
						.map((entry) => entry.subject),
				),
			];

			return [
				{
					uri: row.uri,
					provider: row.provider,
					owner: row.owner,
					name: parsed.name,
					...(parsed.description ? { description: parsed.description } : {}),
					emojis: members,
					createdAt: parsed.createdAt,
				} as PackView,
			];
		})
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));

	return { owner, emojis, packs } as CatalogView;
};
