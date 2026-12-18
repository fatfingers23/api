import { openTestDatabase, type TestDatabase } from "@colibri-social/appview-db";
import type { CommunityHost } from "@colibri-social/community";
import { SPACE_TYPES } from "@colibri-social/lexicons";
import { XrpcError } from "@colibri-social/space";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { healCategoryOrders } from "./category-order.js";
import type { AppContext } from "./context.js";

const OURS = "did:web:appview.example";
const ALIAS = "did:web:alias.example";

let database: TestDatabase;
let puts: string[];
let managing: Map<string, string>;
let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };

const seed = async (community: string) => {
	await database.db.insert(database.tables.categories).values({
		community,
		rkey: "cat",
		name: "cat",
		channelOrder: [],
	});

	await database.db.insert(database.tables.spaces).values({
		uri: `at:space/${community}/channel.text/general`,
		authority: community,
		spaceType: SPACE_TYPES.channelText,
		skey: "general",
		community,
		host: "https://pds.test",
		createdAt: "2026-11-26T12:00:00.000Z",
	});

	await database.db.insert(database.tables.channels).values({
		space: `at:space/${community}/channel.text/general`,
		community,
		spaceType: SPACE_TYPES.channelText,
		skey: "general",
		name: "general",
		category: "cat",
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
		announce: { toCommunity: vi.fn() },
		credentials: { connect: async (did: string) => hostFor(did) },
		writer: {
			spaces: () => ({ configuration: "at:space/config" }),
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

describe("healCategoryOrders", () => {
	it("does not write to a community its PDS says another app manages", async () => {
		await seed("did:plc:moved");
		managing.set("did:plc:moved", "did:web:other.example");

		await healCategoryOrders(context());

		expect(puts).toEqual([]);

		expect(log.info).toHaveBeenCalledWith(
			{ community: "did:plc:moved", code: "ManagedElsewhere" },
			"heal.categoryOrdersSkipped",
		);
	});

	it("keeps repairing communities managed by our primary DID or an alias", async () => {
		await seed("did:plc:primary");
		await seed("did:plc:alias");
		managing.set("did:plc:primary", OURS);
		managing.set("did:plc:alias", ALIAS);

		const repaired = await healCategoryOrders(context());

		expect(repaired).toBe(2);
		expect(puts.sort()).toEqual(["did:plc:alias", "did:plc:primary"]);
		expect(log.info).not.toHaveBeenCalledWith(expect.anything(), "heal.categoryOrdersSkipped");
	});
});
