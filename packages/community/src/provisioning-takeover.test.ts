import { COLLECTIONS, communitySpaces, SELF, SPACE_TYPES } from "@colibri-social/lexicons";
import {
	managedspacePolicy,
	memberspacePolicy,
	type PdsClient,
	type PdsSession,
	type SpacePolicy,
	XrpcError,
} from "@colibri-social/space";
import { beforeEach, describe, expect, it } from "vitest";
import type { CommunityCredentials, StoredCredentials } from "./credentials.js";
import { CommunityProvisioner, ProvisioningRefused, type TakeOverHooks } from "./provisioning.js";
import type { SpaceRegistry } from "./spaces.js";

const A = "did:web:a.test";
const B = "did:web:b.test";
const B_SERVICE = `${B}#colibri_appview`;
const DID = "did:plc:moved";
const CALLER = "did:plc:caller";
const THEIRS = "https://pds.theirs.test";
const PICTURE = { $type: "blob", ref: { $link: "bafyblob" }, mimeType: "image/png", size: 3 };

const uris = communitySpaces(DID);

const channels = [
	`at:space/${DID}/${SPACE_TYPES.channelText}/c1`,
	`at:space/${DID}/${SPACE_TYPES.channelVoice}/c2`,
];

const thread = `at:space/${DID}/${SPACE_TYPES.channelThread}/t1`;

const allSpaces = [
	uris.profile,
	uris.configuration,
	uris.members,
	uris.moderation,
	...channels,
	thread,
];

const typeOf = (uri: string): string => {
	return uri.split("/")[2] as string;
};

let log: string[];
let policies: Map<string, SpacePolicy>;
let records: Map<string, { value: unknown }>;
let hostValue: unknown;
let sessionDid: string;
let failUpdateOn: number | null;
let updateCalls: number;
let listSpacesError: unknown;
let extraListed: Record<string, string[]>;
let updated: string[];
let registered: Array<{ uri: string; community: string | null; host: string }>;
let stored: StoredCredentials[];
let held: Map<string, StoredCredentials>;
let forgotten: string[];
let writes: Array<{ space: string; collection: string; rkey: string; record: unknown }>;
let repoWrites: Array<{ collection: string; record: Record<string, unknown> }>;
let otherCalls: string[];

const key = (space: string, collection: string, rkey: string) => {
	return `${space}|${collection}|${rkey}`;
};

const managedByA = (): SpacePolicy => {
	return managedspacePolicy(`${A}#colibri_appview`);
};

const seedRemote = () => {
	for (const uri of allSpaces) policies.set(uri, managedByA());

	records.set(key(uris.profile, COLLECTIONS.community, SELF), {
		value: {
			$type: COLLECTIONS.community,
			name: "Moved",
			description: "d",
			picture: PICTURE,
			managingApp: A,
		},
	});

	records.set(key(uris.members, COLLECTIONS.role, "owner"), {
		value: { permissions: [], protected: true },
	});

	records.set(key(uris.members, COLLECTIONS.role, "default"), {
		value: { permissions: [], protected: false },
	});

	records.set(key(uris.members, COLLECTIONS.member, CALLER), {
		value: { roles: ["owner", "default"], joinedAt: "2026-01-01T00:00:00.000Z" },
	});

	hostValue = { managingApp: A };
};

const fakePds = (): PdsClient => {
	return {
		service: THEIRS,
		login: async () => ({ did: sessionDid, handle: "moved.example" }) as unknown as PdsSession,
		allSpaces: async (_s: unknown, filter: { spaceType: string }) => {
			if (listSpacesError) throw listSpacesError;

			return [
				...allSpaces.filter((uri) => typeOf(uri) === filter.spaceType && policies.has(uri)),
				...(extraListed[filter.spaceType] ?? []),
			];
		},
		getSpace: async (_s: unknown, space: string) => {
			const policy = policies.get(space);

			if (!policy) throw new XrpcError(404, "SpaceNotFound", "gone", "getSpace");

			return { space, policy };
		},
		getRecord: async (_s: unknown, p: { space: string; collection: string; rkey: string }) => {
			const found = records.get(key(p.space, p.collection, p.rkey));

			return found ? { cid: "cid", value: found.value } : null;
		},
		getPublicRecord: async () => {
			if (hostValue === undefined) throw new XrpcError(400, "RecordNotFound", "none", "getRecord");

			return { value: hostValue };
		},
		updateSpace: async (_s: unknown, p: { space: string; policy: SpacePolicy }) => {
			updateCalls++;

			if (failUpdateOn === updateCalls) {
				throw new XrpcError(500, "InternalServerError", "boom", "u");
			}

			log.push("updateSpace");
			updated.push(p.space);
			policies.set(p.space, p.policy);
		},
		putRecord: async (
			_s: unknown,
			p: { space: string; collection: string; rkey: string; record: unknown },
		) => {
			log.push(`putRecord:${p.collection}`);
			writes.push(p);
			records.set(key(p.space, p.collection, p.rkey), { value: p.record });
		},
		putRepoRecord: async (
			_s: unknown,
			p: { collection: string; record: Record<string, unknown> },
		) => {
			log.push(`putRepoRecord:${p.collection}`);
			repoWrites.push(p);
			hostValue = p.record;
		},
		createSpace: async () => {
			otherCalls.push("createSpace");
		},
		deleteSpace: async () => {
			otherCalls.push("deleteSpace");
		},
	} as unknown as PdsClient;
};

const provisioner = (aliases?: readonly string[]) => {
	const pds = fakePds();

	const credentials = {
		clientFor: () => pds,
		store: async (credentials: StoredCredentials) => {
			log.push("store");
			stored.push(credentials);
			held.set(credentials.community, credentials);
		},
		forget: async (community: string) => {
			forgotten.push(community);
			held.delete(community);
		},
	} as unknown as CommunityCredentials;

	const spaces: SpaceRegistry = {
		register: async (space) => {
			log.push("register");
			registered.push(space);
		},
		forget: async () => undefined,
	};

	return new CommunityProvisioner({
		pds,
		admin: null,
		credentials,
		spaces,
		handleDomain: "colibri.test",
		appviewService: B_SERVICE,
		...(aliases ? { appviewAliases: aliases } : {}),
		now: () => new Date("2026-08-23T00:00:00.000Z"),
	});
};

const takeOver = (aliases?: readonly string[], hooks?: TakeOverHooks) => {
	return provisioner(aliases).takeOver(
		{
			did: DID,
			pdsEndpoint: THEIRS,
			identifier: "moved.example",
			password: "hunter2",
			caller: CALLER,
		},
		hooks,
	);
};

const beforeRegister = {
	beforeRegister: async () => {
		log.push("beforeRegister");
	},
};

const expectRefusal = async (reason: string) => {
	const error = await takeOver().catch((e: unknown) => e);

	expect(error).toBeInstanceOf(ProvisioningRefused);
	expect((error as ProvisioningRefused).reason).toBe(reason);
	expect((error as ProvisioningRefused).message).not.toContain("hunter2");
	expect(stored).toEqual([]);
	expect(forgotten).toEqual([]);
	expect(updated).toEqual([]);
	expect(writes).toEqual([]);
	expect(repoWrites).toEqual([]);
	expect(registered).toEqual([]);
};

beforeEach(() => {
	log = [];
	policies = new Map();
	records = new Map();
	hostValue = undefined;
	sessionDid = DID;
	failUpdateOn = null;
	updateCalls = 0;
	listSpacesError = null;
	extraListed = {};
	updated = [];
	registered = [];
	stored = [];
	held = new Map();
	forgotten = [];
	writes = [];
	repoWrites = [];
	otherCalls = [];
	seedRemote();
});

describe("CommunityProvisioner.takeOver", () => {
	it("repoints every managed space, both records and registers all spaces", async () => {
		const result = await takeOver();

		expect(result).toEqual({
			did: DID,
			handle: "moved.example",
			spaces: allSpaces,
			repointed: allSpaces,
		});

		expect(stored).toEqual([
			{
				community: DID,
				pdsEndpoint: THEIRS,
				identifier: "moved.example",
				password: "hunter2",
				source: "registered",
			},
		]);

		expect(updated.sort()).toEqual([...allSpaces].sort());

		for (const uri of allSpaces) expect(policies.get(uri)).toEqual(managedspacePolicy(B_SERVICE));

		expect(writes).toHaveLength(1);
		expect(writes[0]?.space).toBe(uris.profile);
		expect(writes[0]?.collection).toBe(COLLECTIONS.community);
		expect(writes[0]?.rkey).toBe(SELF);

		expect(writes[0]?.record).toEqual({
			$type: COLLECTIONS.community,
			name: "Moved",
			description: "d",
			picture: PICTURE,
			managingApp: B,
		});

		expect(registered.map((r) => r.uri).sort()).toEqual([...allSpaces].sort());
		expect(registered.every((r) => r.community === DID && r.host === THEIRS)).toBe(true);

		expect(repoWrites).toHaveLength(1);
		expect(repoWrites[0]?.collection).toBe(COLLECTIONS.communityHost);
		expect(repoWrites[0]?.record.managingApp).toBe(B);
	});

	it("applies effects in order with the host record last", async () => {
		await takeOver(undefined, beforeRegister);

		const count = allSpaces.length;

		expect(log).toEqual([
			"store",
			...Array(count).fill("updateSpace"),
			`putRecord:${COLLECTIONS.community}`,
			"beforeRegister",
			...Array(count).fill("register"),
			`putRepoRecord:${COLLECTIONS.communityHost}`,
		]);
	});

	it("registers nothing and keeps the credentials when the beforeRegister hook throws", async () => {
		const failure = new Error("hook failed");

		const error = await takeOver(undefined, {
			beforeRegister: async () => {
				log.push("beforeRegister");

				throw failure;
			},
		}).catch((e: unknown) => e);

		expect(error).toBe(failure);
		expect(log.at(-1)).toBe("beforeRegister");
		expect(registered).toEqual([]);
		expect(repoWrites).toEqual([]);
		expect(stored).toHaveLength(1);
		expect(forgotten).toEqual([]);

		log = [];

		await takeOver(undefined, beforeRegister);

		expect(log).toEqual([
			"store",
			"beforeRegister",
			...Array(allSpaces.length).fill("register"),
			`putRepoRecord:${COLLECTIONS.communityHost}`,
		]);
	});

	it("does not run the beforeRegister hook when refused", async () => {
		sessionDid = "did:plc:someone-else";

		await takeOver(undefined, beforeRegister).catch(() => undefined);

		expect(log).not.toContain("beforeRegister");
	});

	it("creates no spaces and writes no roles, members or channels", async () => {
		await takeOver();

		expect(otherCalls).toEqual([]);
		expect(writes.map((w) => w.collection)).toEqual([COLLECTIONS.community]);
	});

	it("leaves a discoverable profile space alone but still registers it", async () => {
		policies.set(uris.profile, memberspacePolicy({ publicRead: true }));

		const result = await takeOver();

		expect(updated).not.toContain(uris.profile);
		expect(result.repointed).not.toContain(uris.profile);
		expect(result.spaces).toContain(uris.profile);
		expect(registered.map((r) => r.uri)).toContain(uris.profile);
		expect(policies.get(uris.profile)).toEqual(memberspacePolicy({ publicRead: true }));
	});

	it("is idempotent on the resulting state", async () => {
		await takeOver();

		updated = [];
		writes = [];
		repoWrites = [];

		const second = await takeOver();

		expect(updated).toEqual([]);
		expect(writes).toEqual([]);
		expect(repoWrites).toEqual([]);
		expect(second.repointed).toEqual([]);
		expect(second.spaces).toEqual(allSpaces);
	});

	it("treats aliases as already ours", async () => {
		const result = await takeOver([A]);

		expect(result.repointed).toEqual([]);
		expect(updated).toEqual([]);
	});

	it("refuses with identityMismatch when the session DID differs", async () => {
		sessionDid = "did:plc:someone-else";

		await expectRefusal("identityMismatch");
	});

	it("refuses with notACommunity when a fixed space is missing", async () => {
		policies.delete(uris.moderation);

		await expectRefusal("notACommunity");
	});

	it("refuses with notACommunity when the community record is missing", async () => {
		records.delete(key(uris.profile, COLLECTIONS.community, SELF));

		await expectRefusal("notACommunity");
	});

	it("refuses when the PDS lists another account's space among this account's spaces", async () => {
		const victim = `at:space/did:plc:victim/${SPACE_TYPES.channelText}/c9`;

		extraListed[SPACE_TYPES.channelText] = [victim];
		policies.set(victim, managedByA());

		const error = await takeOver().catch((e: unknown) => e);

		expect(registered.map((r) => r.uri)).not.toContain(victim);
		expect(error).toBeInstanceOf(ProvisioningRefused);
		expect((error as ProvisioningRefused).reason).toBe("notACommunity");
		expect((error as ProvisioningRefused).message).toMatch(/does not belong to this account/);
		expect(stored).toEqual([]);
		expect(updated).toEqual([]);
		expect(writes).toEqual([]);
		expect(repoWrites).toEqual([]);
		expect(registered).toEqual([]);
	});

	it("refuses when the PDS lists a space under a type it is not", async () => {
		const misfiled = `at:space/${DID}/${SPACE_TYPES.channelThread}/t9`;

		extraListed[SPACE_TYPES.channelText] = [misfiled];
		policies.set(misfiled, managedByA());

		await expectRefusal("notACommunity");
	});

	it("refuses with forbidden when the caller holds only the default role", async () => {
		records.set(key(uris.members, COLLECTIONS.member, CALLER), {
			value: { roles: ["default"], joinedAt: "2026-01-01T00:00:00.000Z" },
		});

		await expectRefusal("forbidden");
	});

	it("neither stores nor forgets when refused for a DID that already has credentials", async () => {
		const existing: StoredCredentials = {
			community: DID,
			pdsEndpoint: THEIRS,
			identifier: "moved.example",
			password: "the-password-already-held",
			source: "registered",
		};

		held.set(DID, existing);
		records.delete(key(uris.members, COLLECTIONS.member, CALLER));

		await expectRefusal("forbidden");

		expect(held.get(DID)).toEqual(existing);
	});

	it("refuses with appPassword on a bad token scope", async () => {
		listSpacesError = new XrpcError(400, "InvalidToken", "Bad token scope", "listSpaces");

		const error = await takeOver().catch((e: unknown) => e);

		expect((error as ProvisioningRefused).reason).toBe("appPassword");
		expect((error as ProvisioningRefused).message).toMatch(/full password/);
		expect((error as ProvisioningRefused).message).not.toContain("hunter2");
		expect(stored).toEqual([]);
		expect(forgotten).toEqual([]);
	});

	it("propagates other inventory errors unchanged", async () => {
		listSpacesError = new XrpcError(500, "InternalServerError", "down", "listSpaces");

		await expect(takeOver()).rejects.toBe(listSpacesError);
		expect(stored).toEqual([]);
	});

	it("keeps credentials and resumes after a failure part way through", async () => {
		failUpdateOn = 3;

		await expect(takeOver()).rejects.toMatchObject({ code: "InternalServerError" });

		expect(stored).toHaveLength(1);
		expect(forgotten).toEqual([]);
		expect(updated).toHaveLength(2);
		expect(writes).toEqual([]);
		expect(repoWrites).toEqual([]);
		expect(registered).toEqual([]);

		expect(records.get(key(uris.profile, COLLECTIONS.community, SELF))?.value).toMatchObject({
			managingApp: A,
		});

		expect(hostValue).toEqual({ managingApp: A });

		const done = [...updated];

		failUpdateOn = null;
		updated = [];

		const result = await takeOver();

		expect(updated.sort()).toEqual(allSpaces.filter((uri) => !done.includes(uri)).sort());
		expect(result.repointed.sort()).toEqual(updated.sort());
		expect(result.spaces).toEqual(allSpaces);
		expect(forgotten).toEqual([]);
	});
});
