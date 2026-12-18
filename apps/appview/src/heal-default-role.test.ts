import { openTestDatabase, type TestDatabase } from "@colibri-social/appview-db";
import type { CommunityHost } from "@colibri-social/community";
import {
	CommunityLoader,
	DEFAULT_ROLE_PERMISSIONS,
	offeredDefaultsKey,
} from "@colibri-social/community";
import { communitySpaces } from "@colibri-social/lexicons";
import { XrpcError } from "@colibri-social/space";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "./context.js";
import { healOwnerRolePermissions } from "./heal.js";

const OURS = "did:web:appview.example";
const COMMUNITY = "did:plc:communityxxxxxxxxxxxxxxxxxxx";
const NOW = "2026-11-26T12:00:00.000Z";

let database: TestDatabase;
let puts: unknown[];
let managing: string | null;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

const seed = async () => {
	const spaces = communitySpaces(COMMUNITY);

	await database.db.insert(database.tables.communities).values({
		did: COMMUNITY,
		name: "c",
		managingApp: OURS,
		profileSpace: spaces.profile,
		configSpace: spaces.configuration,
		membersSpace: spaces.members,
		moderationSpace: spaces.moderation,
		indexedAt: NOW,
	});

	await database.db.insert(database.tables.roles).values({
		community: COMMUNITY,
		rkey: "default",
		name: "Members",
		permissions: [...DEFAULT_ROLE_PERMISSIONS],
		position: 0,
		protected: false,
		isDefault: true,
	});

	await database.db.insert(database.tables.serviceState).values({
		key: offeredDefaultsKey(COMMUNITY),
		value: JSON.stringify(DEFAULT_ROLE_PERMISSIONS),
		updatedAt: NOW,
	});

	for (const did of ["did:plc:a", "did:plc:b"]) {
		await database.db.insert(database.tables.members).values({
			community: COMMUNITY,
			did,
			roles: [],
			joinedAt: NOW,
			nickname: null,
		});
	}
};

const host = (): CommunityHost => {
	return {
		session: {},
		pds: {
			getSpace: async () => {
				if (!managing) {
					throw new XrpcError(404, "SpaceNotFound", "gone", "com.atproto.space.getSpace");
				}

				return {
					policy: {
						$type: "com.atproto.managedspace.policy",
						managingApp: `${managing}#colibri_appview`,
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
		config: { appviewDids: [OURS] },
		loader: new CommunityLoader({ db: database.db, tables: database.tables }),
		announce: { toCommunity: vi.fn() },
		authzChanges: { publish: vi.fn() },
		credentials: { connect: async () => host() },
		writer: {
			spaces: (community: string) => communitySpaces(community),
			currentRecord: async () => null,
			put: async (_community: string, write: unknown) => {
				puts.push(write);

				return { uri: "at://x", rkey: "x" };
			},
		},
	} as unknown as AppContext;
};

beforeEach(async () => {
	database = await openTestDatabase();
	puts = [];
	managing = null;
	log = { info: vi.fn(), warn: vi.fn() };
	await seed();
});

afterEach(async () => {
	await database.destroy();
});

describe("healOwnerRolePermissions with the real default-role backfill", () => {
	it("logs one skip and nothing else when members lack the role but the Space moved", async () => {
		managing = "did:web:other.example";

		await healOwnerRolePermissions(context());

		expect(puts).toEqual([]);

		expect(log.info).toHaveBeenCalledTimes(1);

		expect(log.info).toHaveBeenCalledWith(
			{ community: COMMUNITY, code: "ManagedElsewhere" },
			"heal.ownerPermissionsSkipped",
		);

		expect(log.warn).not.toHaveBeenCalled();
	});

	it("still grants the role to members of a Space we manage", async () => {
		managing = OURS;

		await healOwnerRolePermissions(context());

		expect(puts).toHaveLength(2);
		expect(log.info).not.toHaveBeenCalledWith(expect.anything(), "heal.ownerPermissionsSkipped");
	});
});
