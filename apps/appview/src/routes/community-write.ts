import { InvalidRequestError } from "@atproto/xrpc-server";
import {
	CommunityCredentialError,
	communitySpaceUris,
	customEmojiPolicy,
	handleChipPolicy,
	has,
	Membership,
	purgeCommunity,
} from "@colibri-social/community";
import { COLLECTIONS, communitySpaces, SELF, social } from "@colibri-social/lexicons";
import { asc, eq } from "drizzle-orm";
import { communityEvent } from "../announce.js";
import type { AppContext } from "../context.js";
import { route } from "../route.js";
import { ActorViews } from "../views/actor.js";
import type { CommunityView } from "../views/community.js";
import { CommunityViews } from "../views/community.js";
import { countMembers } from "./community.js";
import {
	type CommunityImageKind,
	handleDeleteCommunityImage,
	handlePutCommunityImage,
} from "./community-image.js";
import { handleCreateInvitation, handleDeleteInvitation } from "./community-invitation.js";
import {
	handleLeaveCommunity,
	handleSetMemberRoles,
	handleTransferOwnership,
	joinCommunityAndAnnounce,
} from "./community-membership.js";
import { awaitCommunityProjection } from "./community-projection.js";
import {
	handleAdoptCommunity,
	handleCreateCommunity,
	handleRegisterCredentials,
	handleTakeOverCommunity,
} from "./community-provision.js";
import { forbidden, requireCommunity } from "./community-write-shared.js";
import { credentialsUnavailable } from "./failures.js";
import { handleMigrateCommunity } from "./legacy.js";
import { writeCommunitySettings } from "./settings.js";
import type { RouteDeps } from "./types.js";

export const handleUpdateCommunity = async (
	ctx: AppContext,
	communities: CommunityViews,
	callerDid: string,
	input: {
		community: string;
		name?: string;
		description?: string;
		requiresApprovalToJoin?: boolean;
		linkEmbeds?: boolean;
		overrideUserNameColors?: boolean;
		hideOwnerBadge?: boolean;
		customEmoji?: string;
		handleChip?: string;
		labelers?: string[];
	},
): Promise<{ community: CommunityView }> => {
	const row = await requireCommunity(ctx, input.community);
	const authz = await ctx.loader.authz(input.community, callerDid);

	if (!has(authz, "community.manage")) throw forbidden("community.manage");

	const nextName = input.name ?? row.name;
	const nextDescription = input.description ?? row.description ?? undefined;
	const nextRequiresApproval = input.requiresApprovalToJoin ?? row.requiresApproval;
	const nextLinkEmbeds = input.linkEmbeds ?? row.linkEmbeds;
	const nextOverrideUserNameColors = input.overrideUserNameColors ?? row.overrideUserNameColors;
	const nextHideOwnerBadge = input.hideOwnerBadge ?? row.hideOwnerBadge;
	const nextCustomEmoji = customEmojiPolicy(input.customEmoji ?? row.customEmoji);
	const nextHandleChip = handleChipPolicy(input.handleChip ?? row.handleChip);
	const nextLabelers = input.labelers ?? row.labelers;

	const spaces = communitySpaces(input.community);

	const categories = await ctx.database.db
		.select({ rkey: ctx.database.tables.categories.rkey })
		.from(ctx.database.tables.categories)
		.where(eq(ctx.database.tables.categories.community, input.community))
		.orderBy(asc(ctx.database.tables.categories.position));

	const profile = {
		space: spaces.profile,
		collection: COLLECTIONS.community,
		rkey: SELF,
	};

	try {
		await ctx.writer.withRecord(input.community, profile, async () => {
			const existing = await ctx.writer.currentRecord(
				input.community,
				profile.space,
				profile.collection,
				profile.rkey,
			);

			await ctx.writer.put(input.community, {
				...profile,
				record: {
					...(existing ?? {}),
					$type: COLLECTIONS.community,
					name: nextName,
					managingApp: row.managingApp ?? ctx.config.APPVIEW_DID,
					...(nextDescription ? { description: nextDescription } : {}),
					...(row.migratedFrom ? { migratedFrom: row.migratedFrom } : {}),
				},
			});
		});

		await writeCommunitySettings(ctx, ctx.writer, input.community, {
			categoryOrder: categories.map((category) => category.rkey),
			requiresApprovalToJoin: nextRequiresApproval,
			linkEmbeds: nextLinkEmbeds,
			overrideUserNameColors: nextOverrideUserNameColors,
			hideOwnerBadge: nextHideOwnerBadge,
			customEmoji: nextCustomEmoji,
			handleChip: nextHandleChip,
			labelers: nextLabelers,
		});
	} catch (error) {
		if (error instanceof CommunityCredentialError) throw credentialsUnavailable(error);

		throw error;
	}

	ctx.announce.toCommunity(input.community, communityEvent("update", input.community));

	const mergedRow = {
		...row,
		name: nextName,
		description: nextDescription ?? null,
		requiresApproval: nextRequiresApproval,
		linkEmbeds: nextLinkEmbeds,
		overrideUserNameColors: nextOverrideUserNameColors,
		hideOwnerBadge: nextHideOwnerBadge,
		customEmoji: nextCustomEmoji,
		handleChip: nextHandleChip,
		labelers: nextLabelers,
	};

	const total = await countMembers(ctx, input.community);

	return { community: await communities.community(mergedRow, authz, total) };
};

export const handleDeleteCommunity = async (
	ctx: AppContext,
	callerDid: string,
	community: string,
): Promise<void> => {
	await requireCommunity(ctx, community);

	const authz = await ctx.loader.authz(community, callerDid);

	if (!has(authz, "community.delete")) throw forbidden("community.delete");

	const spaces = await communitySpaceUris(ctx.database, community);

	try {
		const host = await ctx.credentials.connect(community);

		await ctx.provisioner.destroy(community, host, spaces);
	} catch (error) {
		if (error instanceof CommunityCredentialError) throw credentialsUnavailable(error);

		throw error;
	}

	await purgeCommunity(ctx.database, community, spaces);

	ctx.announce.communityDeleted(community);
	ctx.authzChanges.publish({ community, collection: COLLECTIONS.member });
};

const handleReorderCategories = async (
	ctx: AppContext,
	callerDid: string,
	input: { community: string; categories: string[] },
): Promise<void> => {
	await requireCommunity(ctx, input.community);

	const authz = await ctx.loader.authz(input.community, callerDid);

	if (!has(authz, "category.update")) throw forbidden("category.update");

	const existing = await ctx.database.db
		.select({ rkey: ctx.database.tables.categories.rkey })
		.from(ctx.database.tables.categories)
		.where(eq(ctx.database.tables.categories.community, input.community));

	const existingSet = new Set(existing.map((category) => category.rkey));
	const suppliedSet = new Set(input.categories);

	const matches =
		existingSet.size === suppliedSet.size &&
		[...existingSet].every((rkey) => suppliedSet.has(rkey));

	if (!matches) {
		throw new InvalidRequestError(
			"the supplied categories do not match the community's existing set",
			"InvalidRequest",
		);
	}

	try {
		await writeCommunitySettings(ctx, ctx.writer, input.community, {
			categoryOrder: input.categories,
		});
	} catch (error) {
		if (error instanceof CommunityCredentialError) throw credentialsUnavailable(error);

		throw error;
	}
};

export const registerCommunityWriteRoutes = ({ server, ctx, auth }: RouteDeps): void => {
	const actors = new ActorViews(ctx);
	const communities = new CommunityViews(ctx, actors);

	const membership = new Membership({
		db: ctx.database.db,
		tables: ctx.database.tables,
		loader: ctx.loader,
		writer: ctx.writer,
	});

	route(server, social.colibri.beta.community.create, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => {
			const body = await handleCreateCommunity(
				ctx,
				communities,
				caller.credentials.did,
				input.body,
			);

			await awaitCommunityProjection(ctx, body.community.did, caller.credentials.did);

			return { encoding: "application/json" as const, body };
		},
	});

	route(server, social.colibri.beta.community.update, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => ({
			encoding: "application/json" as const,
			body: await handleUpdateCommunity(ctx, communities, caller.credentials.did, input.body),
		}),
	});

	route(server, social.colibri.beta.community.putImage, {
		auth: auth.required,
		handler: async ({ params, input, auth: caller }) => ({
			encoding: "application/json" as const,
			body: await handlePutCommunityImage(
				ctx,
				caller.credentials.did,
				{ community: params.community, kind: params.kind as CommunityImageKind },
				input.body as AsyncIterable<Uint8Array> | Uint8Array,
			),
		}),
	});

	route(server, social.colibri.beta.community.deleteImage, {
		auth: auth.required,
		handler: async ({ params, auth: caller }) => ({
			encoding: "application/json" as const,
			body: await handleDeleteCommunityImage(ctx, caller.credentials.did, {
				community: params.community,
				kind: params.kind as CommunityImageKind,
			}),
		}),
	});

	route(server, social.colibri.beta.community.delete, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => {
			await handleDeleteCommunity(ctx, caller.credentials.did, input.body.community);

			return { encoding: "application/json" as const, body: {} };
		},
	});

	route(server, social.colibri.beta.community.join, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => {
			const body = await joinCommunityAndAnnounce(
				ctx,
				actors,
				membership,
				caller.credentials.did,
				input.body.community,
				input.body.invitation,
			);

			return { encoding: "application/json" as const, body };
		},
	});

	route(server, social.colibri.beta.community.leave, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => {
			await handleLeaveCommunity(ctx, membership, caller.credentials.did, input.body.community);

			return { encoding: "application/json" as const, body: {} };
		},
	});

	route(server, social.colibri.beta.community.setMemberRoles, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => ({
			encoding: "application/json" as const,
			body: await handleSetMemberRoles(ctx, actors, membership, caller.credentials.did, input.body),
		}),
	});

	route(server, social.colibri.beta.community.transferOwnership, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => ({
			encoding: "application/json" as const,
			body: await handleTransferOwnership(
				ctx,
				actors,
				membership,
				caller.credentials.did,
				input.body,
			),
		}),
	});

	route(server, social.colibri.beta.community.reorderCategories, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => {
			await handleReorderCategories(ctx, caller.credentials.did, input.body);

			return { encoding: "application/json" as const, body: {} };
		},
	});

	route(server, social.colibri.beta.community.createInvitation, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => ({
			encoding: "application/json" as const,
			body: await handleCreateInvitation(ctx, caller.credentials.did, input.body),
		}),
	});

	route(server, social.colibri.beta.community.deleteInvitation, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => {
			await handleDeleteInvitation(
				ctx,
				caller.credentials.did,
				input.body.community,
				input.body.code,
			);

			return { encoding: "application/json" as const, body: {} };
		},
	});

	route(server, social.colibri.beta.community.adopt, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => {
			const body = await handleAdoptCommunity(ctx, communities, caller.credentials.did, input.body);

			await awaitCommunityProjection(ctx, body.community.did, caller.credentials.did);

			return { encoding: "application/json" as const, body };
		},
	});

	route(server, social.colibri.beta.community.takeOver, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => ({
			encoding: "application/json" as const,
			body: await handleTakeOverCommunity(ctx, communities, caller.credentials.did, input.body),
		}),
	});

	route(server, social.colibri.beta.community.registerCredentials, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => {
			await handleRegisterCredentials(ctx, caller.credentials.did, input.body);

			return { encoding: "application/json" as const, body: {} };
		},
	});

	route(server, social.colibri.beta.community.migrate, {
		auth: auth.required,
		handler: async ({ input, auth: caller }) => ({
			encoding: "application/json" as const,
			body: await handleMigrateCommunity(ctx, caller.credentials.did, input.body.community),
		}),
	});
};
