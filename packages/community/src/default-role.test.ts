import { openTestDatabase, type TestDatabase } from "@colibri-social/appview-db";
import { COLLECTIONS, communitySpaces, PERMISSIONS } from "@colibri-social/lexicons";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	COMMUNITY,
	seedMember as seedMemberIn,
	seedRole as seedRoleIn,
} from "../test/heal-fixtures.js";
import {
	DEFAULT_ROLE_PERMISSIONS,
	ensureDefaultRole,
	lowestRolePosition,
	recordOfferedDefaultsIfAbsent,
} from "./heal.js";
import { CommunityLoader, offeredDefaultsKey } from "./loader.js";
import type { CommunityWriter, RecordWrite } from "./writes.js";

let database: TestDatabase;

beforeEach(async () => {
	database = await openTestDatabase();
});

afterEach(async () => {
	await database.close();
});

const seedRole = (rkey: string, permissions: string[], isProtected: boolean) => {
	return seedRoleIn(database, rkey, permissions, isProtected);
};

const seedOffered = (keys: string[]) => {
	return database.db.insert(database.tables.serviceState).values({
		key: offeredDefaultsKey(COMMUNITY),
		value: JSON.stringify(keys),
		updatedAt: "2026-11-01T00:00:00.000Z",
	});
};

const seedMember = (did: string, roles: string[], nickname: string | null = null) => {
	return seedMemberIn(database, did, roles, nickname);
};

const ensure = (
	writes: RecordWrite[],
	fail: (write: RecordWrite) => boolean = () => false,
	records: Record<string, Record<string, unknown>> = {},
) => {
	return ensureDefaultRole(
		{
			db: database.db,
			tables: database.tables,
			loader: new CommunityLoader({ db: database.db, tables: database.tables }),
			writer: {
				spaces: (community: string) => communitySpaces(community),
				currentRecord: async (
					_community: string,
					_space: string,
					_collection: string,
					rkey: string,
				) => records[rkey] ?? null,
				put: async (_community: string, write: RecordWrite) => {
					if (fail(write)) throw new Error("write refused");

					writes.push(write);

					return { uri: "at://written", rkey: write.rkey ?? "" };
				},
			} as unknown as CommunityWriter,
		},
		COMMUNITY,
	);
};

describe("ensureDefaultRole", () => {
	it("creates a members role below every other role and hands it to every member", async () => {
		await seedRole("3lkowner", [...PERMISSIONS], true);
		await seedRole("3lkmod", ["member.kick"], false);
		await seedMember("did:plc:owner", ["3lkowner"]);
		await seedMember("did:plc:member", [], "Nick");

		const writes: RecordWrite[] = [];
		const backfill = await ensure(writes);

		if (!backfill) throw new Error("expected a backfill");

		expect(backfill.members).toBe(2);
		expect(backfill.failedMembers).toBe(0);

		const [role, ...members] = writes;

		expect(role?.collection).toBe(COLLECTIONS.role);
		expect(role?.rkey).toBe(backfill.role);

		expect(role?.record).toMatchObject({
			name: "Members",
			permissions: [...DEFAULT_ROLE_PERMISSIONS],
			position: 0,
			default: true,
			protected: false,
		});

		const records = members
			.map((write) => write.record)
			.sort((a, b) => String(a.subject).localeCompare(String(b.subject)));

		expect(records).toEqual([
			{
				$type: COLLECTIONS.member,
				subject: "did:plc:member",
				roles: [backfill.role],
				joinedAt: "2026-10-01T00:00:00.000Z",
				nickname: "Nick",
			},
			{
				$type: COLLECTIONS.member,
				subject: "did:plc:owner",
				roles: ["3lkowner", backfill.role],
				joinedAt: "2026-10-01T00:00:00.000Z",
			},
		]);
	});

	const seedDefaultRole = (permissions: string[] = [...DEFAULT_ROLE_PERMISSIONS]) => {
		return database.db.insert(database.tables.roles).values({
			community: COMMUNITY,
			rkey: "3lkmembers",
			name: "Members",
			permissions,
			position: 0,
			isDefault: true,
		});
	};

	it("does nothing when the default role exists and every member holds it", async () => {
		await seedDefaultRole();
		await seedMember("did:plc:member", ["3lkmembers"]);

		const writes: RecordWrite[] = [];

		expect(await ensure(writes)).toBeNull();
		expect(writes).toEqual([]);
	});

	it("keeps an admin's edits on a default role that has no offered record", async () => {
		await seedDefaultRole([]);
		await seedMember("did:plc:member", ["3lkmembers"]);

		const writes: RecordWrite[] = [];

		expect(await ensure(writes)).toBeNull();
		expect(writes).toEqual([]);

		const loader = new CommunityLoader({ db: database.db, tables: database.tables });

		expect(await loader.offeredDefaults(COMMUNITY)).toEqual([...DEFAULT_ROLE_PERMISSIONS]);
		expect(await loader.baseline(COMMUNITY)).toEqual([]);
	});

	it("adds the voice permissions to a default role that predates them", async () => {
		await seedDefaultRole(["thread.create"]);
		await seedOffered(["thread.create"]);
		await seedMember("did:plc:member", ["3lkmembers"]);

		const writes: RecordWrite[] = [];

		const backfill = await ensure(writes, () => false, {
			"3lkmembers": {
				$type: COLLECTIONS.role,
				name: "Everyone",
				permissions: ["thread.create", "mention.roles"],
				position: 0,
				hoisted: false,
				mentionable: false,
				default: true,
			},
		});

		expect(backfill).toMatchObject({
			created: false,
			normalized: true,
			granted: [
				"channel.view",
				"message.send",
				"message.react",
				"message.attach",
				"voice.connect",
				"voice.speak",
				"voice.listen",
				"voice.camera",
				"voice.screenshare",
				"voice.chat",
			],
			members: 0,
		});

		expect(writes).toHaveLength(1);
		expect(writes[0]?.rkey).toBe("3lkmembers");

		expect(writes[0]?.record).toMatchObject({
			name: "Everyone",
			permissions: [
				"thread.create",
				"mention.roles",
				"channel.view",
				"message.send",
				"message.react",
				"message.attach",
				"voice.connect",
				"voice.speak",
				"voice.listen",
				"voice.camera",
				"voice.screenshare",
				"voice.chat",
			],
			default: true,
		});
	});

	it("leaves out a permission the role already holds when it backfills", async () => {
		await seedDefaultRole(["thread.create", "voice.speak"]);
		await seedOffered(["thread.create"]);

		const writes: RecordWrite[] = [];
		const backfill = await ensure(writes);

		expect(backfill?.granted).toEqual([
			"channel.view",
			"message.send",
			"message.react",
			"message.attach",
			"voice.connect",
			"voice.listen",
			"voice.camera",
			"voice.screenshare",
			"voice.chat",
		]);

		expect([...((writes[0]?.record.permissions as string[]) ?? [])].sort()).toEqual(
			[...DEFAULT_ROLE_PERMISSIONS].sort(),
		);
	});

	it("backfills the voice permissions once, so an admin can take them away again", async () => {
		await seedDefaultRole(["thread.create"]);
		await seedOffered(["thread.create"]);

		await ensure([]);

		await database.db
			.update(database.tables.roles)
			.set({ permissions: ["thread.create", "voice.listen"] });

		const writes: RecordWrite[] = [];

		expect(await ensure(writes)).toBeNull();
		expect(writes).toEqual([]);
	});

	it("grants message.react once to a default role offered the earlier defaults", async () => {
		const earlier = DEFAULT_ROLE_PERMISSIONS.filter((key) => key !== "message.react");

		await seedDefaultRole(earlier.filter((key) => key !== "voice.camera"));

		await seedOffered(earlier);

		const writes: RecordWrite[] = [];
		const backfill = await ensure(writes);

		expect(backfill?.granted).toEqual(["message.react"]);
		expect(writes[0]?.record.permissions).not.toContain("voice.camera");

		const loader = new CommunityLoader({ db: database.db, tables: database.tables });

		expect(await loader.offeredDefaults(COMMUNITY)).toEqual([...DEFAULT_ROLE_PERMISSIONS]);
	});

	it("never re-adds thread.create to a default role an admin took it from", async () => {
		await seedDefaultRole(["voice.speak"]);
		await seedOffered(["thread.create"]);

		const writes: RecordWrite[] = [];
		const backfill = await ensure(writes);

		expect(backfill?.granted).toEqual([
			"channel.view",
			"message.send",
			"message.react",
			"message.attach",
			"voice.connect",
			"voice.listen",
			"voice.camera",
			"voice.screenshare",
			"voice.chat",
		]);

		expect(writes[0]?.record.permissions).not.toContain("thread.create");
	});

	it("tries the backfill again on the next run when the role write fails", async () => {
		await seedDefaultRole(["thread.create"]);
		await seedOffered(["thread.create"]);

		await expect(ensure([], (write) => write.rkey === "3lkmembers")).rejects.toThrow(
			"write refused",
		);

		const writes: RecordWrite[] = [];
		const backfill = await ensure(writes);

		expect(backfill?.granted).toHaveLength(10);
	});

	it("never backfills a default role it created itself", async () => {
		await seedMember("did:plc:member", []);

		const created = await ensure([]);

		await database.db.insert(database.tables.roles).values({
			community: COMMUNITY,
			rkey: created?.role ?? "",
			name: "Members",
			permissions: ["thread.create"],
			position: 0,
			isDefault: true,
		});

		await database.db.update(database.tables.members).set({ roles: [created?.role ?? ""] });

		const writes: RecordWrite[] = [];

		expect(await ensure(writes)).toBeNull();
		expect(writes).toEqual([]);
	});

	it("repairs a member who holds no default role, whichever way they joined", async () => {
		await seedDefaultRole();
		await seedMember("did:plc:holder", ["3lkmembers"]);
		await seedMember("did:plc:migrated", ["3lkmod"]);

		const writes: RecordWrite[] = [];
		const backfill = await ensure(writes);

		expect(backfill).toMatchObject({
			role: "3lkmembers",
			created: false,
			normalized: false,
			members: 1,
			failedMembers: 0,
		});

		expect(writes).toHaveLength(1);
		expect(writes[0]?.record.roles).toEqual(["3lkmod", "3lkmembers"]);
	});

	it("retries a member whose earlier write failed on the next run", async () => {
		await seedDefaultRole();
		await seedMember("did:plc:a", []);

		const partial = await ensure([], (write) => write.rkey === "did:plc:a");

		expect(partial).toMatchObject({ members: 0, failedMembers: 1 });

		const retry: RecordWrite[] = [];
		const healed = await ensure(retry);

		expect(healed).toMatchObject({ created: false, members: 1, failedMembers: 0 });
		expect(retry.map((write) => write.rkey)).toEqual(["did:plc:a"]);
	});

	it("recreates the default role when its record is gone", async () => {
		await seedMember("did:plc:member", ["3lkdeleted"]);

		const writes: RecordWrite[] = [];
		const backfill = await ensure(writes);

		expect(backfill?.created).toBe(true);
		expect(writes[0]?.record.default).toBe(true);
		expect(writes[1]?.record.roles).toEqual(["3lkdeleted", backfill?.role]);
	});

	it("rewrites a default role record that claims to be hoisted or mentionable", async () => {
		await seedDefaultRole();
		await seedMember("did:plc:member", ["3lkmembers"]);

		const writes: RecordWrite[] = [];

		const backfill = await ensure(writes, () => false, {
			"3lkmembers": {
				$type: COLLECTIONS.role,
				name: "Everyone",
				permissions: ["thread.create"],
				position: 0,
				hoisted: true,
				mentionable: true,
				default: true,
			},
		});

		expect(backfill).toMatchObject({ created: false, normalized: true, members: 0 });

		expect(writes[0]?.record).toMatchObject({
			name: "Everyone",
			hoisted: false,
			mentionable: false,
			default: true,
		});
	});

	it("keeps going past a member write that fails and counts it", async () => {
		await seedMember("did:plc:a", []);
		await seedMember("did:plc:b", []);

		const writes: RecordWrite[] = [];
		const backfill = await ensure(writes, (write) => write.rkey === "did:plc:a");

		expect(backfill?.members).toBe(1);
		expect(backfill?.failedMembers).toBe(1);
	});

	it("places the role below the lowest existing position", () => {
		expect(lowestRolePosition([])).toBe(0);
		expect(lowestRolePosition([{ position: 1000 }])).toBe(0);
		expect(lowestRolePosition([{ position: 1000 }, { position: 0 }])).toBe(-1);
	});
});

describe("recordOfferedDefaultsIfAbsent", () => {
	const loader = () => {
		return new CommunityLoader({ db: database.db, tables: database.tables });
	};

	it("records the current defaults for a community that has no offered set", async () => {
		await recordOfferedDefaultsIfAbsent(database, COMMUNITY);

		expect(await loader().offeredDefaults(COMMUNITY)).toEqual([...DEFAULT_ROLE_PERMISSIONS]);
	});

	it("keeps an offered set that is already recorded", async () => {
		await seedOffered(["thread.create"]);

		await recordOfferedDefaultsIfAbsent(database, COMMUNITY);

		expect(await loader().offeredDefaults(COMMUNITY)).toEqual(["thread.create"]);
	});
});
