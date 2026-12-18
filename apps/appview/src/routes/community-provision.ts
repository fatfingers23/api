import { InvalidRequestError } from "@atproto/xrpc-server";
import {
	DEFAULT_ROLE_NAME,
	DEFAULT_ROLE_PERMISSIONS,
	isAdmin,
	isCredentialRejection,
	type ProvisionedCommunity,
	ProvisioningRefused,
	recordOfferedDefaults,
	recordOfferedDefaultsIfAbsent,
	type TakenOverCommunity,
} from "@colibri-social/community";
import { PERMISSIONS } from "@colibri-social/lexicons";
import { XrpcError } from "@colibri-social/space";
import { eq } from "drizzle-orm";
import { communityCreatedEvent, communityProgressEvent } from "../announce.js";
import type { AppContext } from "../context.js";
import { backfillDefaultRole } from "../heal.js";
import type { CommunityView, CommunityViews } from "../views/community.js";
import { handleGetCommunity } from "./community.js";
import { awaitCommunityProjection, type ProjectionWaitOptions } from "./community-projection.js";

type ProvisionedInput = {
	name: string;
	description?: string;
	requiresApprovalToJoin?: boolean;
	overrideUserNameColors?: boolean;
};

const provisionedView = async (
	communities: CommunityViews,
	callerDid: string,
	provisioned: ProvisionedCommunity,
	input: ProvisionedInput,
	managingApp: string,
): Promise<{ community: CommunityView }> => {
	const now = new Date().toISOString();

	const row = {
		did: provisioned.did,
		handle: provisioned.handle,
		name: input.name,
		description: input.description ?? null,
		managingApp,
		pictureCid: null,
		bannerCid: null,
		requiresApproval: input.requiresApprovalToJoin ?? false,
		linkEmbeds: true,
		overrideUserNameColors: input.overrideUserNameColors ?? false,
		hideOwnerBadge: false,
		customEmoji: "all",
		handleChip: "owner",
		labelers: [] as string[],
		migratedFrom: null,
		profileSpace: provisioned.spaces.profile,
		configSpace: provisioned.spaces.configuration,
		membersSpace: provisioned.spaces.members,
		moderationSpace: provisioned.spaces.moderation,
		indexedAt: now,
	};

	const authz = {
		actor: callerDid,
		community: provisioned.did,
		isOwner: false,
		isBanned: false,
		member: {
			did: callerDid,
			roles: [provisioned.ownerRole, provisioned.memberRole],
			joinedAt: now,
			nickname: null,
		},
		roles: [
			{
				rkey: provisioned.ownerRole,
				name: "Owner",
				permissions: [...PERMISSIONS],
				position: 1000,
				hoisted: true,
				mentionable: false,
				protected: true,
				isDefault: false,
				channelOverrides: [],
			},
			{
				rkey: provisioned.memberRole,
				name: DEFAULT_ROLE_NAME,
				permissions: [...DEFAULT_ROLE_PERMISSIONS],
				position: 0,
				hoisted: false,
				mentionable: false,
				protected: false,
				isDefault: true,
				channelOverrides: [],
			},
		],
	};

	return { community: await communities.community(row, authz, 1) };
};

export const announceCommunityCreated = async (
	ctx: AppContext,
	communities: CommunityViews,
	creator: string,
	provisioned: ProvisionedCommunity,
	input: ProvisionedInput,
): Promise<{ community: CommunityView }> => {
	const body = await provisionedView(
		communities,
		creator,
		provisioned,
		input,
		ctx.config.APPVIEW_DID,
	);

	ctx.announce.toUser(creator, communityCreatedEvent(body.community));

	return body;
};

const isTransportFailure = (error: unknown): error is Error => {
	return (
		error instanceof Error &&
		(error.name === "TypeError" || error.name === "AbortError" || error.name === "TimeoutError")
	);
};

const provisioningFailure = (error: unknown): never => {
	if (error instanceof ProvisioningRefused) {
		switch (error.reason) {
			case "identityMismatch":
				throw new InvalidRequestError(error.message, "IdentityMismatch");
			case "alreadyASpaceCommunity":
				throw new InvalidRequestError(error.message, "AlreadyExists");
			case "adminUnavailable":
				throw new InvalidRequestError(error.message, "PdsUnavailable");
			case "notACommunity":
				throw new InvalidRequestError(error.message, "NotACommunity");
			case "forbidden":
				throw new InvalidRequestError(error.message, "Forbidden");
			case "appPassword":
				throw new InvalidRequestError(error.message, "CredentialsRejected");
		}
	}

	if (error instanceof XrpcError) {
		if (/exists|available|taken/i.test(error.code)) {
			throw new InvalidRequestError(error.message, "AlreadyExists");
		}

		if (error.status === 501 || error.code === "MethodNotImplemented") {
			throw new InvalidRequestError(
				`${error.message} (does that PDS implement com.atproto.space.createSpace?)`,
				"SpacesUnsupported",
			);
		}

		throw new InvalidRequestError(error.message, "UpstreamFailure");
	}

	if (isTransportFailure(error)) {
		throw new InvalidRequestError(
			`could not reach the PDS while provisioning (${error.message})`,
			"UpstreamFailure",
		);
	}

	throw error;
};

export const handleCreateCommunity = async (
	ctx: AppContext,
	communities: CommunityViews,
	callerDid: string,
	input: {
		name: string;
		description?: string;
		requiresApprovalToJoin?: boolean;
		overrideUserNameColors?: boolean;
	},
): Promise<{ community: CommunityView }> => {
	let provisioned: ProvisionedCommunity;

	try {
		provisioned = await ctx.provisioner.create(
			{
				name: input.name,
				description: input.description,
				creator: callerDid,
				requiresApprovalToJoin: input.requiresApprovalToJoin,
				overrideUserNameColors: input.overrideUserNameColors,
			},
			(progress) => ctx.announce.toUser(callerDid, communityProgressEvent(progress)),
		);
	} catch (error) {
		return provisioningFailure(error);
	}

	await recordOfferedDefaults(ctx.database, provisioned.did);

	return await announceCommunityCreated(ctx, communities, callerDid, provisioned, input);
};

export const handleAdoptCommunity = async (
	ctx: AppContext,
	communities: CommunityViews,
	callerDid: string,
	input: {
		did: string;
		identifier: string;
		password: string;
		name: string;
		description?: string;
		requiresApprovalToJoin?: boolean;
	},
): Promise<{ community: CommunityView }> => {
	const [existing] = await ctx.database.db
		.select({ did: ctx.database.tables.communities.did })
		.from(ctx.database.tables.communities)
		.where(eq(ctx.database.tables.communities.did, input.did))
		.limit(1);

	if (existing) {
		throw new InvalidRequestError(`${input.did} is already a community here`, "AlreadyExists");
	}

	let pdsEndpoint: string;

	try {
		pdsEndpoint = await ctx.hosts.hostFor(input.did);
	} catch (error) {
		throw new InvalidRequestError(
			error instanceof Error ? error.message : `could not resolve the PDS for ${input.did}`,
			"UpstreamFailure",
		);
	}

	let provisioned: ProvisionedCommunity;

	try {
		provisioned = await ctx.provisioner.adopt(
			{
				did: input.did,
				pdsEndpoint,
				identifier: input.identifier,
				password: input.password,
				name: input.name,
				description: input.description,
				creator: callerDid,
				requiresApprovalToJoin: input.requiresApprovalToJoin,
			},
			(progress) => ctx.announce.toUser(callerDid, communityProgressEvent(progress)),
		);
	} catch (error) {
		if (isCredentialRejection(error)) {
			await ctx.credentials.forget(input.did);

			throw new InvalidRequestError(
				"the PDS refused the given identifier and password",
				"CredentialsRejected",
			);
		}

		await ctx.credentials.forget(input.did);

		return provisioningFailure(error);
	}

	await recordOfferedDefaults(ctx.database, provisioned.did);

	return await announceCommunityCreated(ctx, communities, callerDid, provisioned, input);
};

export const handleTakeOverCommunity = async (
	ctx: AppContext,
	communities: CommunityViews,
	callerDid: string,
	input: { did: string; identifier: string; password: string },
	projection?: ProjectionWaitOptions,
): Promise<{ community: CommunityView }> => {
	let pdsEndpoint: string;

	try {
		pdsEndpoint = await ctx.hosts.hostFor(input.did);
	} catch (error) {
		throw new InvalidRequestError(
			error instanceof Error ? error.message : `could not resolve the PDS for ${input.did}`,
			"UpstreamFailure",
		);
	}

	let taken: TakenOverCommunity;

	try {
		taken = await ctx.provisioner.takeOver(
			{
				did: input.did,
				pdsEndpoint,
				identifier: input.identifier,
				password: input.password,
				caller: callerDid,
			},
			// Before the first registration starts a sweep: until the offered defaults are
			// recorded, admission grants every member the baseline permissions. A Space this
			// AppView already manages keeps the set it was offered.
			{ beforeRegister: () => recordOfferedDefaultsIfAbsent(ctx.database, input.did) },
		);
	} catch (error) {
		if (isCredentialRejection(error)) {
			throw new InvalidRequestError(
				"the PDS refused the given identifier and password",
				"CredentialsRejected",
			);
		}

		return provisioningFailure(error);
	}

	ctx.log.info(
		{
			community: input.did,
			caller: callerDid,
			repointed: taken.repointed.length,
			spaces: taken.spaces.length,
		},
		"community.takenOver",
	);

	const indexed = await awaitCommunityProjection(ctx, input.did, callerDid, projection);

	if (!indexed) {
		throw new InvalidRequestError(
			"the takeover completed and indexing is still running, so the community is not visible yet; calling again is safe",
			"IndexingPending",
		);
	}

	return await handleGetCommunity(ctx, communities, input.did, callerDid);
};

export const handleRegisterCredentials = async (
	ctx: AppContext,
	callerDid: string,
	input: { community: string; identifier: string; password: string },
): Promise<void> => {
	if (await ctx.credentials.has(input.community)) {
		const authz = await ctx.loader.authz(input.community, callerDid);

		if (!isAdmin(authz)) {
			throw new InvalidRequestError(
				"only an administrator of this community may replace its stored credentials",
				"Forbidden",
			);
		}
	}

	let pdsEndpoint: string;

	try {
		pdsEndpoint = await ctx.hosts.hostFor(input.community);
	} catch (error) {
		throw new InvalidRequestError(
			error instanceof Error ? error.message : "could not resolve the community's PDS",
			"UpstreamFailure",
		);
	}

	const client = ctx.credentials.clientFor(pdsEndpoint);

	try {
		await client.login({ identifier: input.identifier, password: input.password });
	} catch {
		throw new InvalidRequestError(
			"the PDS refused the given identifier and password",
			"CredentialsRejected",
		);
	}

	await ctx.credentials.store({
		community: input.community,
		pdsEndpoint,
		identifier: input.identifier,
		password: input.password,
		source: "registered",
	});

	void backfillDefaultRole(ctx, input.community);
};
