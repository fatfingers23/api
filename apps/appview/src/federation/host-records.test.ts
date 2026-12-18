import { openTestDatabase, type TestDatabase } from "@colibri-social/appview-db";
import type { CommunityHost } from "@colibri-social/community";
import { XrpcError } from "@colibri-social/space";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../context.js";
import { backfillHostRecords } from "./host-records.js";

const OURS = "did:web:appview.example";
const ALIAS = "did:web:alias.example";
const NOW = "2026-11-26T12:00:00.000Z";

let database: TestDatabase;
let written: string[];
let published: Map<string, string>;
let held: Set<string>;
let managing: Map<string, string>;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

const insertCommunity = (did: string, managingApp: string | null) => {
	return database.db.insert(database.tables.communities).values({
		did,
		name: did,
		managingApp,
		profileSpace: `at:space/${did}/profile/self`,
		configSpace: `at:space/${did}/configuration/self`,
		membersSpace: `at:space/${did}/members/self`,
		moderationSpace: `at:space/${did}/moderation/self`,
		indexedAt: NOW,
	});
};

const hostFor = (did: string): CommunityHost => {
	return {
		session: { did, handle: did, run: vi.fn() },
		pds: {
			getSpace: async () => {
				const app = managing.get(did);

				if (!app) {
					throw new XrpcError(404, "SpaceNotFound", "gone", "com.atproto.space.getSpace");
				}

				return {
					policy: {
						$type: "com.atproto.managedspace.policy",
						managingApp: `${app}#colibri_appview`,
					},
				};
			},
			getPublicRecord: async () => {
				const managingApp = published.get(did);

				if (!managingApp) {
					throw new XrpcError(400, "RecordNotFound", "not found", "com.atproto.repo.getRecord");
				}

				return { value: { managingApp } };
			},
			putRepoRecord: async () => {
				if (did.endsWith("broken")) {
					throw new XrpcError(403, "Forbidden", "missing scope", "com.atproto.repo.putRecord");
				}

				written.push(did);

				return { uri: `at://${did}`, cid: "bafycid" };
			},
		},
	} as unknown as CommunityHost;
};

const context = () => {
	return {
		database,
		log,
		config: {
			APPVIEW_DID: OURS,
			appviewDids: [OURS, ALIAS],
		},
		credentials: {
			has: async (did: string) => held.has(did),
			connect: async (did: string) => hostFor(did),
		},
	} as unknown as AppContext;
};

beforeEach(async () => {
	database = await openTestDatabase();
	written = [];
	published = new Map();
	held = new Set();
	managing = new Map();
	log = { info: vi.fn(), warn: vi.fn() };
});

afterEach(async () => {
	await database.destroy();
});

describe("backfillHostRecords", () => {
	it("writes the record for communities this AppView manages and holds credentials for", async () => {
		await insertCommunity("did:plc:missing", OURS);
		await insertCommunity("did:plc:legacy", null);
		await insertCommunity("did:plc:current", OURS);
		await insertCommunity("did:plc:elsewhere", "did:web:other.example");
		await insertCommunity("did:plc:nocreds", OURS);
		await insertCommunity("did:plc:aliased", ALIAS);

		held = new Set([
			"did:plc:missing",
			"did:plc:legacy",
			"did:plc:current",
			"did:plc:elsewhere",
			"did:plc:aliased",
		]);

		published.set("did:plc:current", OURS);

		await backfillHostRecords(context());

		expect(written.sort()).toEqual(["did:plc:aliased", "did:plc:legacy", "did:plc:missing"]);

		expect(log.info).toHaveBeenCalledWith(
			{ written: 3, code: "HostRecordsWritten" },
			"federation.hostRecords",
		);
	});

	it("logs a failed write and carries on with the next community", async () => {
		await insertCommunity("did:plc:broken", OURS);
		await insertCommunity("did:plc:fine", OURS);
		held = new Set(["did:plc:broken", "did:plc:fine"]);

		await backfillHostRecords(context());

		expect(written).toEqual(["did:plc:fine"]);

		expect(log.warn).toHaveBeenCalledWith(
			{ community: "did:plc:broken", code: "Forbidden" },
			"federation.hostRecordFailed",
		);
	});

	it("skips a community whose PDS says another app manages it", async () => {
		await insertCommunity("did:plc:moved", OURS);
		held = new Set(["did:plc:moved"]);
		managing.set("did:plc:moved", "did:web:other.example");

		await backfillHostRecords(context());

		expect(written).toEqual([]);

		expect(log.info).toHaveBeenCalledWith(
			{ community: "did:plc:moved", code: "ManagedElsewhere" },
			"federation.hostRecordSkipped",
		);
	});

	it("still writes when the PDS names our primary DID or an alias", async () => {
		await insertCommunity("did:plc:primary", OURS);
		await insertCommunity("did:plc:alias", OURS);
		held = new Set(["did:plc:primary", "did:plc:alias"]);
		managing.set("did:plc:primary", OURS);
		managing.set("did:plc:alias", ALIAS);

		await backfillHostRecords(context());

		expect(written.sort()).toEqual(["did:plc:alias", "did:plc:primary"]);
		expect(log.info).not.toHaveBeenCalledWith(expect.anything(), "federation.hostRecordSkipped");
	});

	it("logs and moves on, without writing, when the policy cannot be read", async () => {
		await insertCommunity("did:plc:unreadable", OURS);
		held = new Set(["did:plc:unreadable"]);

		const base = context();

		base.credentials.connect = async (did: string) => {
			const host = hostFor(did);

			host.pds.getSpace = async () => {
				throw new XrpcError(500, "InternalServerError", "boom", "com.atproto.space.getSpace");
			};

			return host;
		};

		await backfillHostRecords(base);

		expect(written).toEqual([]);

		expect(log.warn).toHaveBeenCalledWith(
			{ community: "did:plc:unreadable", code: "InternalServerError" },
			"federation.hostRecordFailed",
		);
	});
});
