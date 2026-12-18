import {
	CommunityCredentialError,
	type CommunityWriter,
	ensureDefaultRole,
	healOwnerPermissions,
	healPermissionOverrides,
} from "@colibri-social/community";
import { COLLECTIONS } from "@colibri-social/lexicons";
import { XrpcError } from "@colibri-social/space";
import { roleEvent } from "./announce.js";
import type { AppContext } from "./context.js";
import { ManagedElsewhereError, type SweepWriter, sweepWriter } from "./managed-elsewhere.js";

const failureCode = (error: unknown): string => {
	if (error instanceof CommunityCredentialError) return error.failure;
	if (error instanceof XrpcError) return error.code;

	return "Unknown";
};

const healOverrides = async (
	ctx: AppContext,
	community: string,
	writer: CommunityWriter = ctx.writer,
): Promise<void> => {
	const healed = await healPermissionOverrides(
		{
			db: ctx.database.db,
			tables: ctx.database.tables,
			loader: ctx.loader,
			writer,
		},
		community,
	);

	if (healed) {
		ctx.log.info({ community, ...healed, code: "PermissionOverridesHealed" }, "heal.overrides");
	}
};

const backfills = new Map<string, Promise<void>>();

export const backfillDefaultRole = (
	ctx: AppContext,
	community: string,
	sweep?: SweepWriter,
): Promise<void> => {
	const running = backfills.get(community);

	if (running) return running;

	const pending = runDefaultRoleBackfill(ctx, community, sweep).finally(() =>
		backfills.delete(community),
	);

	backfills.set(community, pending);

	return pending;
};

const runDefaultRoleBackfill = async (
	ctx: AppContext,
	community: string,
	sweep?: SweepWriter,
): Promise<void> => {
	const writer = sweep?.writer ?? ctx.writer;

	try {
		const backfill = await ensureDefaultRole(
			{
				db: ctx.database.db,
				tables: ctx.database.tables,
				loader: ctx.loader,
				writer,
			},
			community,
		);

		if (sweep?.skipped()) return;

		if (!backfill) {
			await healOverrides(ctx, community, writer);

			return;
		}

		if (backfill.created || backfill.normalized) {
			ctx.announce.toCommunity(
				community,
				roleEvent(backfill.created ? "create" : "update", community, backfill.role),
			);
		}

		if (backfill.members > 0) {
			ctx.authzChanges.publish({ community, collection: COLLECTIONS.member });
		}

		const detail = {
			community,
			role: backfill.role,
			members: backfill.members,
			...(backfill.granted.length > 0 ? { granted: backfill.granted } : {}),
			code: backfill.created
				? "DefaultRoleCreated"
				: backfill.granted.length > 0
					? "DefaultRolePermissionsGranted"
					: backfill.normalized
						? "DefaultRoleNormalized"
						: "DefaultRoleRepaired",
		};

		await healOverrides(ctx, community, writer);

		if (sweep?.skipped()) return;

		if (backfill.failedMembers > 0) {
			ctx.log.warn(
				{ ...detail, failedMembers: backfill.failedMembers, code: "MemberWriteFailed" },
				"heal.defaultRolePartial",
			);

			return;
		}

		ctx.log.info(detail, "heal.defaultRole");
	} catch (error) {
		if (error instanceof ManagedElsewhereError) return;

		const code = failureCode(error);

		if (error instanceof CommunityCredentialError) {
			ctx.log.info({ community, code }, "heal.defaultRoleSkipped");

			return;
		}

		ctx.log.warn({ community, code }, "heal.defaultRoleFailed");
	}
};

export const healOwnerRolePermissions = async (ctx: AppContext): Promise<void> => {
	const rows = await ctx.database.db
		.select({ did: ctx.database.tables.communities.did })
		.from(ctx.database.tables.communities);

	for (const { did } of rows) {
		const sweep = sweepWriter(ctx, did);

		try {
			const healed = await healOwnerPermissions({ loader: ctx.loader, writer: sweep.writer }, did);

			if (healed.length > 0 && !sweep.skipped()) {
				ctx.log.info({ community: did, roles: healed }, "heal.ownerPermissions");
			}
		} catch (error) {
			if (!sweep.skipped()) {
				ctx.log.warn({ community: did, err: error }, "heal.ownerPermissionsFailed");
			}
		}

		if (!sweep.skipped()) await backfillDefaultRole(ctx, did, sweep);

		if (sweep.skipped()) {
			ctx.log.info({ community: did, code: "ManagedElsewhere" }, "heal.ownerPermissionsSkipped");
		}
	}
};
