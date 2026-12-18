import {
	COLLECTIONS,
	COMMUNITY_SPACE_TYPES,
	communitySpaces,
	SELF,
	SPACE_TYPES,
} from "@colibri-social/lexicons";
import { type SpacePolicy, tryParseSpaceRef, XrpcError } from "@colibri-social/space";
import { type ActorAuthz, holdsAdministrator, holdsOwnerRole, type RoleState } from "./authz.js";
import type { CommunityHost } from "./credentials.js";

export const TAKEOVER_SPACE_TYPES: readonly string[] = [
	...COMMUNITY_SPACE_TYPES,
	SPACE_TYPES.channelText,
	SPACE_TYPES.channelVoice,
	SPACE_TYPES.channelThread,
];

export type InventoriedSpace = { uri: string; spaceType: string; policy: SpacePolicy };

export type SpaceInventory = {
	did: string;
	spaces: InventoriedSpace[];
	community: Record<string, unknown> | null;
	hostRecord: { managingApp?: string } | null;
};

export type RepointPlan = {
	policies: string[];
	communityRecord: boolean;
	hostRecord: boolean;
	untouched: string[];
};

const MANAGED_POLICY = "com.atproto.managedspace.policy";

const appviewService = (did: string): string => {
	return `${did}#colibri_appview`;
};

const isNotFound = (error: unknown, code: string): boolean => {
	return error instanceof XrpcError && error.code === code;
};

const policyOf = async (host: CommunityHost, space: string): Promise<SpacePolicy | null> => {
	try {
		return (await host.pds.getSpace(host.session, space)).policy;
	} catch (error) {
		if (isNotFound(error, "SpaceNotFound")) return null;

		throw error;
	}
};

const readCommunity = async (
	host: CommunityHost,
	did: string,
): Promise<Record<string, unknown> | null> => {
	try {
		const record = await host.pds.getRecord<Record<string, unknown>>(host.session, {
			space: communitySpaces(did).profile,
			repo: did,
			collection: COLLECTIONS.community,
			rkey: SELF,
		});

		return record?.value ?? null;
	} catch (error) {
		if (isNotFound(error, "SpaceNotFound")) return null;

		throw error;
	}
};

const readHostRecord = async (
	host: CommunityHost,
	did: string,
): Promise<{ managingApp?: string } | null> => {
	try {
		const stored = await host.pds.getPublicRecord<{ value?: { managingApp?: unknown } }>(
			did,
			COLLECTIONS.communityHost,
			SELF,
		);

		const managingApp = stored.value?.managingApp;

		return typeof managingApp === "string" ? { managingApp } : {};
	} catch (error) {
		if (isNotFound(error, "RecordNotFound")) return null;

		throw error;
	}
};

export class ForeignSpaceListed extends Error {
	constructor(
		readonly space: string,
		readonly did: string,
		readonly spaceType: string,
	) {
		super(`the PDS listed ${space} as a ${spaceType} space of ${did}, and it is not one`);
		this.name = "ForeignSpaceListed";
	}
}

const ensureListedAs = (uri: string, did: string, spaceType: string): void => {
	const ref = tryParseSpaceRef(uri);

	if (ref?.authority !== did || ref.spaceType !== spaceType) {
		throw new ForeignSpaceListed(uri, did, spaceType);
	}
};

export const inventorySpace = async (host: CommunityHost, did: string): Promise<SpaceInventory> => {
	const listings = await Promise.all(
		TAKEOVER_SPACE_TYPES.map(async (spaceType) => ({
			spaceType,
			uris: await host.pds.allSpaces(host.session, { spaceDid: did, spaceType }),
		})),
	);

	for (const { spaceType, uris } of listings) {
		for (const uri of uris) ensureListedAs(uri, did, spaceType);
	}

	const spaces: InventoriedSpace[] = [];

	for (const { spaceType, uris } of listings) {
		for (const uri of uris) {
			const policy = await policyOf(host, uri);

			if (policy) spaces.push({ uri, spaceType, policy });
		}
	}

	return {
		did,
		spaces,
		community: await readCommunity(host, did),
		hostRecord: await readHostRecord(host, did),
	};
};

export type CategorySummary = { rkey: string; name: string; overrides: boolean };

const LEGACY_SCOPE_LISTS = [
	"allowedRoles",
	"allowedMembers",
	"visibleToRoles",
	"visibleToMembers",
] as const;

// The older fields are honoured only while permissionOverrides is absent.
const carriesPermissionOverrides = (value: Record<string, unknown>): boolean => {
	if (Array.isArray(value.permissionOverrides)) return value.permissionOverrides.length > 0;

	return (
		value.ownerOnly === true ||
		LEGACY_SCOPE_LISTS.some((field) => {
			const entries = value[field];

			return Array.isArray(entries) && entries.length > 0;
		})
	);
};

export const inventoryCategories = async (
	host: CommunityHost,
	did: string,
): Promise<CategorySummary[]> => {
	const space = communitySpaces(did).configuration;
	const categories: CategorySummary[] = [];
	let cursor: string | undefined;

	try {
		do {
			const page = await host.pds.listRecords<Record<string, unknown> | null>(host.session, {
				space,
				repo: did,
				collection: COLLECTIONS.category,
				cursor,
			});

			for (const record of page.records) {
				const value = record.value ?? {};

				categories.push({
					rkey: record.rkey,
					name: typeof value.name === "string" ? value.name : record.rkey,
					overrides: carriesPermissionOverrides(value),
				});
			}

			cursor = page.cursor;
		} while (cursor);
	} catch (error) {
		if (isNotFound(error, "SpaceNotFound")) return [];

		throw error;
	}

	return categories;
};

export const isCommunity = (inventory: SpaceInventory): boolean => {
	const present = new Set(inventory.spaces.map((space) => space.uri));
	const required = Object.values(communitySpaces(inventory.did));

	return required.every((uri) => present.has(uri)) && typeof inventory.community?.name === "string";
};

export const repointPlan = (
	inventory: SpaceInventory,
	appview: { did: string; aliases: readonly string[] },
): RepointPlan => {
	const dids = [appview.did, ...appview.aliases];
	const services = new Set(dids.map(appviewService));

	const plan: RepointPlan = {
		policies: [],
		communityRecord: false,
		hostRecord: false,
		untouched: [],
	};

	for (const space of inventory.spaces) {
		const { policy } = space;

		if (policy.$type !== MANAGED_POLICY) {
			plan.untouched.push(space.uri);
		} else if (!services.has(policy.managingApp)) {
			plan.policies.push(space.uri);
		}
	}

	const community = inventory.community?.managingApp;

	plan.communityRecord = !(typeof community === "string" && dids.includes(community));

	plan.hostRecord = !(
		inventory.hostRecord?.managingApp && dids.includes(inventory.hostRecord.managingApp)
	);

	return plan;
};

const strings = (value: unknown): string[] => {
	return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
};

export const callerMayTakeOver = async (
	host: CommunityHost,
	did: string,
	caller: string,
): Promise<boolean> => {
	const space = communitySpaces(did).members;

	const member = await host.pds.getRecord<{ roles?: unknown; joinedAt?: string }>(host.session, {
		space,
		repo: did,
		collection: COLLECTIONS.member,
		rkey: caller,
	});

	if (!member) return false;

	const keys = strings(member.value.roles);
	const roles: RoleState[] = [];

	for (const key of keys) {
		const record = await host.pds.getRecord<{ permissions?: unknown; protected?: boolean }>(
			host.session,
			{ space, repo: did, collection: COLLECTIONS.role, rkey: key },
		);

		if (!record) continue;

		roles.push({
			rkey: key,
			name: key,
			permissions: strings(record.value.permissions),
			position: 0,
			hoisted: false,
			mentionable: false,
			protected: record.value.protected === true,
			isDefault: false,
			channelOverrides: [],
		});
	}

	const authz: ActorAuthz = {
		actor: caller,
		community: did,
		isOwner: false,
		isBanned: false,
		member: { did: caller, roles: keys, joinedAt: member.value.joinedAt ?? "", nickname: null },
		roles,
	};

	return holdsOwnerRole(authz) || holdsAdministrator(authz);
};

export const managedElsewhere = async (
	host: CommunityHost,
	did: string,
	ours: readonly string[],
): Promise<boolean> => {
	const policy = await policyOf(host, communitySpaces(did).members);

	if (policy?.$type !== MANAGED_POLICY) return false;

	return !ours.map(appviewService).includes(policy.managingApp);
};
