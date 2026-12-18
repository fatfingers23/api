import { openTestDatabase, type TestDatabase } from "@colibri-social/appview-db";
import type { CommunityHost } from "@colibri-social/community";
import { XrpcError } from "@colibri-social/space";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "./context.js";

const OURS = "did:web:appview.example";
const ALIAS = "did:web:alias.example";
const NOW = "2026-11-26T12:00:00.000Z";

let database: TestDatabase;
let puts: string[];
let managing: Map<string, string>;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

vi.mock("@colibri-social/community", async (importOriginal) => {
	const original = await importOriginal<typeof import("@colibri-social/community")>();

	return {
		...original,
		healOwnerPermissions: async (
			deps: { writer: { put: (c: string, w: unknown) => unknown } },
			did: string,
		) => {
			await deps.writer.put(did, { space: "s", collection: "c", record: {} });

			return ["owner"];
		},
		ensureDefaultRole: async (
			deps: { writer: { put: (c: string, w: unknown) => unknown } },
			did: string,
		) => {
			await deps.writer.put(did, { space: "s", collection: "c", record: {} });

			return null;
		},
		healPermissionOverrides: async () => null,
	};
});

const { healOwnerRolePermissions } = await import("./heal.js");

const insertCommunity = (did: string) => {
	return database.db.insert(database.tables.communities).values({
		did,
		name: did,
		managingApp: OURS,
		profileSpace: `at:space/${did}/profile/self`,
		configSpace: `at:space/${did}/configuration/self`,
		membersSpace: `at:space/${did}/members/self`,
		moderationSpace: `at:space/${did}/moderation/self`,
		indexedAt: NOW,
	});
};

const hostFor = (did: string): CommunityHost => {
	return {
		session: { did },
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
		},
	} as unknown as CommunityHost;
};

const context = () => {
	return {
		database,
		log,
		config: { appviewDids: [OURS, ALIAS] },
		loader: {},
		announce: { toCommunity: vi.fn() },
		authzChanges: { publish: vi.fn() },
		credentials: { connect: async (did: string) => hostFor(did) },
		writer: {
			spaces: () => ({}),
			put: async (did: string) => {
				puts.push(did);
			},
		},
	} as unknown as AppContext;
};

beforeEach(async () => {
	database = await openTestDatabase();
	puts = [];
	managing = new Map();
	log = { info: vi.fn(), warn: vi.fn() };
});

afterEach(async () => {
	await database.destroy();
});

describe("healOwnerRolePermissions", () => {
	it("does not write to a community its PDS says another app manages", async () => {
		await insertCommunity("did:plc:moved");
		managing.set("did:plc:moved", "did:web:other.example");

		await healOwnerRolePermissions(context());

		expect(puts).toEqual([]);

		expect(log.info).toHaveBeenCalledWith(
			{ community: "did:plc:moved", code: "ManagedElsewhere" },
			"heal.ownerPermissionsSkipped",
		);
	});

	it("keeps healing communities managed by our primary DID or an alias", async () => {
		await insertCommunity("did:plc:primary");
		await insertCommunity("did:plc:alias");
		managing.set("did:plc:primary", OURS);
		managing.set("did:plc:alias", ALIAS);

		await healOwnerRolePermissions(context());

		expect(puts.sort()).toEqual([
			"did:plc:alias",
			"did:plc:alias",
			"did:plc:primary",
			"did:plc:primary",
		]);

		expect(log.info).not.toHaveBeenCalledWith(expect.anything(), "heal.ownerPermissionsSkipped");
	});
});
