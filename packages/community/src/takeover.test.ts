import { COLLECTIONS, communitySpaces, SELF, SPACE_TYPES } from "@colibri-social/lexicons";
import { type PdsClient, type SpacePolicy, XrpcError } from "@colibri-social/space";
import { beforeEach, describe, expect, it } from "vitest";
import type { CommunityHost } from "./credentials.js";
import {
	callerMayTakeOver,
	ForeignSpaceListed,
	inventoryCategories,
	inventorySpace,
	isCommunity,
	managedElsewhere,
	repointPlan,
	type SpaceInventory,
	TAKEOVER_SPACE_TYPES,
} from "./takeover.js";

const DID = "did:plc:community";
const A = "did:web:a.test";
const B = "did:web:b.test";
const B_OLD = "did:web:b-old.test";
const CALLER = "did:plc:caller";
const VICTIM = "did:plc:victim";

const managed = (app: string): SpacePolicy => {
	return { $type: "com.atproto.managedspace.policy", managingApp: `${app}#colibri_appview` };
};

const memberspace = { $type: "com.atproto.memberspace.policy" } as SpacePolicy;

type Record_ = { space: string; repo: string; collection: string; rkey: string; value: unknown };

let spaces: Record<string, string[]>;
let policies: Record<string, SpacePolicy | "missing">;
let records: Record_[];
let hostValue: unknown;
let listed: string[];

const fakeHost = (options: { pageSize?: number; missingSpaces?: boolean } = {}): CommunityHost => {
	const pds = {
		listRecords: async (
			_s: unknown,
			params: { space: string; repo: string; collection: string; cursor?: string },
		) => {
			if (options.missingSpaces) {
				throw new XrpcError(400, "SpaceNotFound", "gone", "com.atproto.space.listRecords");
			}

			const matching = records.filter(
				(r) =>
					r.space === params.space && r.repo === params.repo && r.collection === params.collection,
			);

			const start = Number(params.cursor ?? 0);
			const end = options.pageSize ? start + options.pageSize : matching.length;

			return {
				records: matching
					.slice(start, end)
					.map((r) => ({ collection: r.collection, rkey: r.rkey, cid: "cid", value: r.value })),
				...(end < matching.length ? { cursor: String(end) } : {}),
			};
		},
		allSpaces: async (_s: unknown, filter: { spaceDid: string; spaceType: string }) => {
			listed.push(filter.spaceType);

			return spaces[filter.spaceType] ?? [];
		},
		getSpace: async (_s: unknown, space: string) => {
			const policy = policies[space];

			if (!policy || policy === "missing") {
				throw new XrpcError(404, "SpaceNotFound", "gone", "com.atproto.space.getSpace");
			}

			return { space, policy };
		},
		getRecord: async (
			_s: unknown,
			params: { space: string; repo: string; collection: string; rkey: string },
		) => {
			const found = records.find(
				(r) =>
					r.space === params.space &&
					r.repo === params.repo &&
					r.collection === params.collection &&
					r.rkey === params.rkey,
			);

			return found ? { cid: "cid", value: found.value } : null;
		},
		getPublicRecord: async () => {
			if (hostValue === undefined) {
				throw new XrpcError(400, "RecordNotFound", "none", "com.atproto.repo.getRecord");
			}

			return { value: hostValue };
		},
	} as unknown as PdsClient;

	return { pds, session: { did: DID } as unknown as CommunityHost["session"] };
};

const uris = communitySpaces(DID);

const seedFullCommunity = () => {
	spaces = {
		[SPACE_TYPES.communityProfile]: [uris.profile],
		[SPACE_TYPES.communityConfiguration]: [uris.configuration],
		[SPACE_TYPES.communityMembers]: [uris.members],
		[SPACE_TYPES.communityModeration]: [uris.moderation],
		[SPACE_TYPES.channelText]: [`at:space/${DID}/${SPACE_TYPES.channelText}/c1`],
	};

	for (const uri of [uris.profile, uris.configuration, uris.members, uris.moderation]) {
		policies[uri] = managed(A);
	}

	policies[`at:space/${DID}/${SPACE_TYPES.channelText}/c1`] = managed(A);
};

beforeEach(() => {
	spaces = {};
	policies = {};
	records = [];
	hostValue = undefined;
	listed = [];
});

describe("inventorySpace", () => {
	it("lists every takeover type and returns policies, community and host record", async () => {
		seedFullCommunity();

		records.push({
			space: uris.profile,
			repo: DID,
			collection: COLLECTIONS.community,
			rkey: SELF,
			value: { name: "Hello", managingApp: A },
		});

		hostValue = { managingApp: A };

		const inventory = await inventorySpace(fakeHost(), DID);

		expect(listed).toEqual([...TAKEOVER_SPACE_TYPES]);
		expect(TAKEOVER_SPACE_TYPES).toHaveLength(7);
		expect(inventory.did).toBe(DID);
		expect(inventory.spaces).toHaveLength(5);

		expect(inventory.spaces.find((s) => s.uri === uris.members)).toEqual({
			uri: uris.members,
			spaceType: SPACE_TYPES.communityMembers,
			policy: managed(A),
		});

		expect(inventory.community).toEqual({ name: "Hello", managingApp: A });
		expect(inventory.hostRecord).toEqual({ managingApp: A });
	});

	it("leaves out a space that has gone missing", async () => {
		seedFullCommunity();
		policies[uris.moderation] = "missing";

		const inventory = await inventorySpace(fakeHost(), DID);

		expect(inventory.spaces.map((s) => s.uri)).not.toContain(uris.moderation);
		expect(inventory.spaces).toHaveLength(4);
	});

	it("gives null for a missing host record and community record", async () => {
		seedFullCommunity();

		const inventory = await inventorySpace(fakeHost(), DID);

		expect(inventory.hostRecord).toBeNull();
		expect(inventory.community).toBeNull();
	});

	it("refuses a listed space that belongs to another account", async () => {
		seedFullCommunity();

		const foreign = `at:space/${VICTIM}/${SPACE_TYPES.channelText}/c9`;

		spaces[SPACE_TYPES.channelText]?.push(foreign);
		policies[foreign] = managed(A);

		const error = await inventorySpace(fakeHost(), DID).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(ForeignSpaceListed);
		expect((error as ForeignSpaceListed).space).toBe(foreign);
	});

	it("refuses a listed space of another type than the one asked for", async () => {
		seedFullCommunity();

		const misfiled = `at:space/${DID}/${SPACE_TYPES.channelThread}/t9`;

		spaces[SPACE_TYPES.channelText]?.push(misfiled);
		policies[misfiled] = managed(A);

		const error = await inventorySpace(fakeHost(), DID).catch((e: unknown) => e);

		expect(error).toBeInstanceOf(ForeignSpaceListed);
		expect((error as ForeignSpaceListed).space).toBe(misfiled);
	});

	it("refuses a listed value that is not a space reference", async () => {
		seedFullCommunity();

		spaces[SPACE_TYPES.channelText]?.push("not a space");

		await expect(inventorySpace(fakeHost(), DID)).rejects.toBeInstanceOf(ForeignSpaceListed);
	});
});

const inventoryOf = (overrides: Partial<SpaceInventory> = {}): SpaceInventory => {
	return {
		did: DID,
		spaces: [uris.profile, uris.configuration, uris.members, uris.moderation].map((uri) => ({
			uri,
			spaceType: "t",
			policy: managed(A),
		})),
		community: { name: "Hello", managingApp: A },
		hostRecord: { managingApp: A },
		...overrides,
	};
};

describe("isCommunity", () => {
	it("is true with all four spaces and a named community record", () => {
		expect(isCommunity(inventoryOf())).toBe(true);
	});

	it("is false when a community space is missing", () => {
		const inventory = inventoryOf();

		inventory.spaces.pop();

		expect(isCommunity(inventory)).toBe(false);
	});

	it("is false without a string name", () => {
		expect(isCommunity(inventoryOf({ community: { name: 3 } }))).toBe(false);
		expect(isCommunity(inventoryOf({ community: null }))).toBe(false);
	});
});

describe("repointPlan", () => {
	const appview = { did: B, aliases: [B_OLD] };

	it("plans only policies naming an app that is not ours", () => {
		const channel = (app: string, n: number) => {
			return {
				uri: `at:space/${DID}/c/${n}`,
				spaceType: "c",
				policy: managed(app),
			};
		};

		const inventory = inventoryOf({
			spaces: [
				channel(A, 1),
				channel(B, 2),
				channel(B_OLD, 3),
				{ uri: uris.profile, spaceType: "p", policy: memberspace },
			],
		});

		const plan = repointPlan(inventory, appview);

		expect(plan.policies).toEqual([`at:space/${DID}/c/1`]);
		expect(plan.untouched).toEqual([uris.profile]);
	});

	it("flags community and host records that name another app", () => {
		const plan = repointPlan(inventoryOf(), appview);

		expect(plan.communityRecord).toBe(true);
		expect(plan.hostRecord).toBe(true);
	});

	it("leaves records already naming us or an alias", () => {
		const ours = repointPlan(
			inventoryOf({ community: { managingApp: B }, hostRecord: { managingApp: B } }),
			appview,
		);

		const alias = repointPlan(
			inventoryOf({ community: { managingApp: B_OLD }, hostRecord: { managingApp: B_OLD } }),
			appview,
		);

		expect(ours).toMatchObject({ communityRecord: false, hostRecord: false });
		expect(alias).toMatchObject({ communityRecord: false, hostRecord: false });
	});

	it("flags a null host record", () => {
		expect(repointPlan(inventoryOf({ hostRecord: null }), appview).hostRecord).toBe(true);
	});
});

describe("callerMayTakeOver", () => {
	const member = (roles: string[]) => {
		records.push({
			space: uris.members,
			repo: DID,
			collection: COLLECTIONS.member,
			rkey: CALLER,
			value: { roles },
		});
	};

	const role = (rkey: string, value: Record<string, unknown>) => {
		records.push({
			space: uris.members,
			repo: DID,
			collection: COLLECTIONS.role,
			rkey,
			value,
		});
	};

	it("allows a holder of a protected role", async () => {
		member(["owner"]);
		role("owner", { protected: true, permissions: [] });

		expect(await callerMayTakeOver(fakeHost(), DID, CALLER)).toBe(true);
	});

	it("allows a role with the administrator permission", async () => {
		member(["admin"]);
		role("admin", { protected: false, permissions: ["community.admin"] });

		expect(await callerMayTakeOver(fakeHost(), DID, CALLER)).toBe(true);
	});

	it("refuses a member holding only the default role", async () => {
		member(["everyone", "gone"]);
		role("everyone", { protected: false, permissions: ["message.send"] });

		expect(await callerMayTakeOver(fakeHost(), DID, CALLER)).toBe(false);
	});

	it("refuses a caller without a member record", async () => {
		role("owner", { protected: true, permissions: [] });

		expect(await callerMayTakeOver(fakeHost(), DID, CALLER)).toBe(false);
	});

	it.each([
		["a string", "o"],
		["an object", { 0: "owner" }],
	])("refuses, without throwing, a member record whose roles is %s", async (_name, roles) => {
		records.push({
			space: uris.members,
			repo: DID,
			collection: COLLECTIONS.member,
			rkey: CALLER,
			value: { roles },
		});

		role("o", { protected: true, permissions: [] });
		role("owner", { protected: true, permissions: [] });

		expect(await callerMayTakeOver(fakeHost(), DID, CALLER)).toBe(false);
	});

	it("treats a role whose permissions is not an array as granting nothing", async () => {
		member(["admin"]);
		role("admin", { protected: false, permissions: "community.admin" });

		expect(await callerMayTakeOver(fakeHost(), DID, CALLER)).toBe(false);
	});

	it("still allows a protected role whose permissions is malformed", async () => {
		member(["owner"]);
		role("owner", { protected: true, permissions: { "community.admin": true } });

		expect(await callerMayTakeOver(fakeHost(), DID, CALLER)).toBe(true);
	});
});

describe("inventoryCategories", () => {
	const category = (rkey: string, value: Record<string, unknown>) => {
		records.push({
			space: uris.configuration,
			repo: DID,
			collection: COLLECTIONS.category,
			rkey,
			value: { channelOrder: [], ...value },
		});
	};

	it("says, per category, whether it carries permission overrides", async () => {
		category("c1", { name: "Text channels" });

		category("c2", {
			name: "Staff",
			permissionOverrides: [{ role: "r1", deny: ["channel.view"] }],
		});

		category("c3", { name: "Cleared", permissionOverrides: [] });

		expect(await inventoryCategories(fakeHost(), DID)).toEqual([
			{ rkey: "c1", name: "Text channels", overrides: false },
			{ rkey: "c2", name: "Staff", overrides: true },
			{ rkey: "c3", name: "Cleared", overrides: false },
		]);
	});

	it.each([
		["ownerOnly", { ownerOnly: true }],
		["allowedRoles", { allowedRoles: ["r1"] }],
		["allowedMembers", { allowedMembers: [CALLER] }],
		["visibleToRoles", { visibleToRoles: ["r1"] }],
		["visibleToMembers", { visibleToMembers: [CALLER] }],
	])("counts the older %s field while permissionOverrides is absent", async (_field, value) => {
		category("c1", { name: "Old", ...value });
		category("c2", { name: "Superseded", ...value, permissionOverrides: [] });

		expect(await inventoryCategories(fakeHost(), DID)).toEqual([
			{ rkey: "c1", name: "Old", overrides: true },
			{ rkey: "c2", name: "Superseded", overrides: false },
		]);
	});

	it("follows the cursor", async () => {
		category("c1", { name: "One", ownerOnly: true });
		category("c2", { name: "Two" });

		expect((await inventoryCategories(fakeHost({ pageSize: 1 }), DID)).map((c) => c.rkey)).toEqual([
			"c1",
			"c2",
		]);
	});

	it("gives none when the configuration space does not exist", async () => {
		expect(await inventoryCategories(fakeHost({ missingSpaces: true }), DID)).toEqual([]);
	});
});

describe("managedElsewhere", () => {
	it("is true when managed by an app that is not ours", async () => {
		policies[uris.members] = managed(A);

		expect(await managedElsewhere(fakeHost(), DID, [B])).toBe(true);
	});

	it("is false when ours includes the managing app", async () => {
		policies[uris.members] = managed(A);

		expect(await managedElsewhere(fakeHost(), DID, [B, A])).toBe(false);
	});

	it("is false when the policy is not managed", async () => {
		policies[uris.members] = memberspace;

		expect(await managedElsewhere(fakeHost(), DID, [B])).toBe(false);
	});

	it("is false when the space does not exist", async () => {
		expect(await managedElsewhere(fakeHost(), DID, [B])).toBe(false);
	});
});
