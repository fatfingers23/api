import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createPeerStore, type Database, openDatabase } from "@colibri-social/appview-db";
import { BlobCache, BlobService, DiskOriginalCache, DiskVariantCache } from "@colibri-social/blobs";
import {
	admitCommunityWrites,
	Bridges,
	CommunityCredentials,
	CommunityLoader,
	CommunityProvisioner,
	CommunityWriter,
	RateLimitKeys,
	SecretBox,
	spaceRegistry,
} from "@colibri-social/community";
import {
	createGifsClient,
	createPreviewCache,
	createTtlCache,
	type LinkEmbed,
} from "@colibri-social/embeds";
import {
	IdentityResolver,
	MissingPdsError,
	mintServiceAuth,
	SERVICE_FRAGMENTS,
	ServiceAuth,
	serviceId,
} from "@colibri-social/identity";
import type { ProjectionDeps } from "@colibri-social/projections";
import {
	DidDocumentSpaceHostResolver,
	PdsAdmin,
	PdsClient,
	parseSpaceRef,
	SpaceClient,
	SpaceCredentials,
} from "@colibri-social/space";
import { RepoHostMissingError, SpaceSyncEngine } from "@colibri-social/space-sync";
import { createVoiceSfu, parseIceServers } from "@colibri-social/voice";
import {
	ARTWORK_CACHE_MAX_ENTRIES,
	ARTWORK_CACHE_TTL_MS,
	type ArtworkEntry,
} from "./activity-artwork.js";
import { GAME_CACHE_MAX_ENTRIES, GAME_CACHE_TTL_MS, type GameEntry } from "./activity-game.js";
import { type Announcer, silentAnnouncer } from "./announce.js";
import { type AuthzChanges, createAuthzChanges } from "./authz-changes.js";
import { createConfigStore } from "./cluster/config-store.js";
import { fallbackBlobBucket } from "./cluster/fallback-bucket.js";
import { createRegistry } from "./cluster/registry.js";
import { remoteBlobBucket } from "./cluster/remote-bucket.js";
import type { WriteProxy } from "./cluster/write-proxy.js";
import type { Config } from "./config.js";
import { buildDidDocuments, serviceAuthAudience } from "./did-web.js";
import { createDrainState } from "./drain.js";
import { createDeclaredStore } from "./federation/declared.js";
import { createDeliveries } from "./federation/deliveries.js";
import { createForwarder } from "./federation/forward.js";
import { createRemoteCommunities } from "./federation/remote-communities.js";
import { createSpaceHosts } from "./federation/space-hosts.js";
import { HostOAuth } from "./host-oauth.js";
import {
	createLinkEmbedResolver,
	PREVIEW_CACHE_MAX_ENTRIES,
	PREVIEW_CACHE_TTL_MS,
} from "./link-embeds.js";
import { localRouteFetch } from "./local-route.js";
import { migrateUnderLock, waitForMigrations } from "./locks.js";
import { createLogger, type Logger } from "./logger.js";
import { polyfillBlobIndex, polyfillBlobSource, polyfillBucket } from "./polyfill/blobs.js";
import { RateLimitReporter } from "./rate-limit-report.js";
import {
	drizzleCredentialStorage,
	drizzleIdentityStore,
	drizzleNotifyTokens,
	drizzleStoredPreviews,
	drizzleSyncStore,
} from "./stores.js";
import { turnCredentialsFor } from "./turn.js";
import { createVideoArtworkClient } from "./video-artwork.js";
import { createVoiceCalls } from "./voice-calls.js";
import type { VoiceRoster } from "./ws/voice.js";

const emptyVoiceRoster: VoiceRoster = {
	isJoined: () => false,
	apply: async () => {},
	settled: async () => {},
};

const authorityOf = (space: string): string | null => {
	try {
		return parseSpaceRef(space).authority;
	} catch {
		return null;
	}
};

export type AppContext = Awaited<ReturnType<typeof createContext>>;

export const createContext = async (config: Config) => {
	const log = createLogger(config);

	const database: Database = openDatabase({
		url: config.DATABASE_URL,
		...(config.DATABASE_AUTH_TOKEN ? { authToken: config.DATABASE_AUTH_TOKEN } : {}),
		maxConnections: config.DATABASE_MAX_CONNECTIONS,
		...(config.DATABASE_READ_URL ? { readUrl: config.DATABASE_READ_URL } : {}),
		onPoolError: (error) => log.warn({ err: error }, "database.idleClientLost"),
	});

	if (!config.ROLES.includes("main")) {
		await waitForMigrations(database, log);
	} else if (!(await migrateUnderLock(database))) {
		log.warn("migrations.deferredReadOnly");
	}

	const keypair = await Secp256k1Keypair.import(config.SIGNING_KEY, {
		exportable: true,
	});

	const secrets = await SecretBox.fromBase64(config.CREDENTIAL_ENCRYPTION_KEY);

	const identityFetch =
		config.NODE_ENV !== "production" || config.PLC_URL.startsWith("http:")
			? { fetch: globalThis.fetch }
			: {};

	const identity = new IdentityResolver({
		...identityFetch,
		plcUrl: config.PLC_URL,
		staleSeconds: 60 * 60,
		maxSeconds: 24 * 60 * 60,
		store: drizzleIdentityStore(database),
		handleTtlSeconds: config.HANDLE_CACHE_TTL_SECONDS,
		negativeHandleTtlSeconds: config.HANDLE_NEGATIVE_CACHE_TTL_SECONDS,
		handleConcurrency: config.IDENTITY_CONCURRENCY,
	});

	const serviceAuth = new ServiceAuth({
		audience: serviceAuthAudience(config.appviewDids),
		maxLifetimeSeconds: config.SERVICE_AUTH_MAX_LIFETIME_SECONDS,
		resolver: identity,
	});

	const pdsFetch = config.PDS_LOCAL_URL
		? localRouteFetch({
				publicUrl: config.PDS_URL,
				localUrl: config.PDS_LOCAL_URL,
				onFallback: (error) => log.warn({ err: error }, "pds.localUnreachable"),
			})
		: undefined;

	const pdsFetchOption = pdsFetch ? { fetch: pdsFetch } : {};

	const pds = new PdsClient({
		service: config.PDS_URL,
		...pdsFetchOption,
	});

	const admin = config.PDS_ADMIN_PASSWORD
		? new PdsAdmin(pds.xrpc, { password: config.PDS_ADMIN_PASSWORD })
		: null;

	const hosts = new DidDocumentSpaceHostResolver({
		...identityFetch,
		plcUrl: config.PLC_URL,
	});

	let hostOAuth: HostOAuth | null = null;

	const rateLimitKeys = new RateLimitKeys({
		db: database.db,
		tables: database.tables,
		secrets,
		log: (event, detail) => log.warn(detail, event),
	});

	const credentials = new CommunityCredentials({
		db: database.db,
		tables: database.tables,
		secrets,
		pds,
		admin,
		hostHeaders: rateLimitKeys,
		oauth: {
			open: async (community) => {
				if (!hostOAuth) throw new Error("host sign-in is not configured");

				return hostOAuth.open(community);
			},
			revoke: async (community) => {
				await hostOAuth?.revoke(community);
			},
		},
		currentHost: (community) => hosts.refresh(community),
		log: (event, detail) => log.warn(detail, event),
	});

	hostOAuth = config.HOST_OAUTH_PRIVATE_KEY
		? await HostOAuth.create({
				database,
				secrets,
				publicUrl: config.PUBLIC_URL,
				privateKey: config.HOST_OAUTH_PRIVATE_KEY,
				keyId: config.HOST_OAUTH_KEY_ID,
				plcUrl: config.PLC_URL,
				allowHttp: config.NODE_ENV !== "production",
				handleOf: async (did) => (await identity.resolveDid(did)).handle ?? did,
				onLost: (community) => {
					void credentials
						.markNeedsReauth(community)
						.catch((error: unknown) => log.warn({ community, err: error }, "hostOAuth.markFailed"));
				},
			})
		: null;

	const notifyTokens = drizzleNotifyTokens(database);

	const spaceCredentials = new SpaceCredentials({
		hosts,
		storage: drizzleCredentialStorage(database),
		delegation: async (space) => delegationFor(space),
		notify: async (space) => ({
			endpoint: config.PUBLIC_URL,
			token: await notifyTokens.tokenFor(space),
		}),
		renewBeforeSeconds: 120,
		hostHeaders: rateLimitKeys,
		...pdsFetchOption,
	});

	const spaceClient = new SpaceClient({
		hosts,
		credentials: spaceCredentials,
		kemKeys: identity,
		hostHeaders: rateLimitKeys,
		...pdsFetchOption,
	});

	const loader = new CommunityLoader({
		db: database.db,
		tables: database.tables,
	});

	const authzChanges = createAuthzChanges();

	const rateLimitReporter = new RateLimitReporter(log);

	const projections: ProjectionDeps = {
		db: database.db,
		tables: database.tables,
		now: () => new Date().toISOString(),
		admit: admitCommunityWrites(database.tables),
		onSkipped: (ref, reason) =>
			log.warn({ space: ref.space.uri, collection: ref.collection, reason }, "record.skipped"),
		burstLimits: {
			messages: config.RATE_LIMIT_MESSAGES,
			reactions: config.RATE_LIMIT_REACTIONS,
		},
		onRateLimited: (ref, hit) => rateLimitReporter.report(ref, hit, "sync"),
		onAuthzChanged: (change) => authzChanges.publish(change),
	};

	const writer = new CommunityWriter({
		credentials,
		mirror: { db: database.db, tables: database.tables, projections },
	});

	const bridges = new Bridges({
		db: database.db,
		tables: database.tables,
		loader,
		writer,
		importRateLimit: {
			capacity: config.BRIDGE_IMPORT_BURST,
			refillPerSecond: config.BRIDGE_IMPORT_RATE,
		},
		keyedImportRateLimit: {
			capacity: config.BRIDGE_IMPORT_BURST_WITH_KEY,
			refillPerSecond: config.BRIDGE_IMPORT_RATE_WITH_KEY,
		},
		hasRateLimitKey: (community) => rateLimitKeys.isActive(community),
	});

	const sync = new SpaceSyncEngine({
		client: spaceClient,
		credentials: spaceCredentials,
		store: drizzleSyncStore(database, projections, {
			threadIdleSeconds: config.THREAD_IDLE_SECONDS,
		}),
		hosts: {
			hostFor: async (did) => {
				const resolved = await identity.resolveDid(did).catch((error: unknown) => {
					if (error instanceof MissingPdsError) {
						throw new RepoHostMissingError(did, { cause: error });
					}

					throw error;
				});

				return resolved.pds ?? config.PDS_URL;
			},
		},
		keys: identity,
		canRenew: async (space) => {
			const authority = authorityOf(space);

			return authority !== null && (await credentials.has(authority));
		},
		concurrency: config.SYNC_WORKERS,
		maxRepoBytes: config.SYNC_MAX_CAR_BYTES,
		workerThreads: config.SYNC_WORKER_THREADS,
		sweepIntervalMs: config.SYNC_SWEEP_SECONDS * 1000,
		...(config.SYNC_IDLE_AFTER_SECONDS > 0
			? {
					idle: {
						idleAfterMs: config.SYNC_IDLE_AFTER_SECONDS * 1000,
						idleSweepIntervalMs: config.SYNC_IDLE_SWEEP_SECONDS * 1000,
					},
				}
			: {}),
		log: (event, detail, level = "warn") => log[level](detail, event),
	});

	const spaces = spaceRegistry({
		database,
		onRegistered: (uri) => {
			void sync.sweepSpace(uri).catch((error) => log.warn({ space: uri, error }, "sweep.failed"));
		},
		onForgotten: (uri) => {
			sync.notifySpaceDeleted(uri);
		},
	});

	const provisioner = new CommunityProvisioner({
		pds,
		admin,
		credentials,
		spaces,
		handleDomain: config.COMMUNITY_HANDLE_DOMAIN,
		appviewService: serviceId(config.APPVIEW_DID, SERVICE_FRAGMENTS.appview),
		requiresInviteCode: config.PDS_REQUIRES_INVITE,
		appviewAliases: config.appviewDids.filter((did) => did !== config.APPVIEW_DID),
		...(config.COMMUNITY_EMAIL_DOMAIN ? { emailDomain: config.COMMUNITY_EMAIL_DOMAIN } : {}),
	});

	const ownBucket = polyfillBucket(config.polyfillBucket);
	const blobNodes = createRegistry(database);

	const currentMainUrl = async (): Promise<string | null> => {
		const main = await blobNodes.mainNode().catch(() => null);

		if (!main) {
			return config.MAIN_NODE_URL ?? null;
		}

		return main.id === config.NODE_ID ? null : main.tailnetUrl;
	};

	const mainBucket =
		!config.ROLES.includes("main") && config.MAIN_NODE_URL
			? remoteBlobBucket({
					mainUrl: currentMainUrl,
					secretFile: config.NODE_SECRET_FILE,
				})
			: null;

	const polyfillBlobs = {
		index: polyfillBlobIndex(database),
		ownBucket,
		bucket:
			ownBucket && mainBucket
				? fallbackBlobBucket({ direct: ownBucket, fallback: mainBucket, log })
				: (ownBucket ?? mainBucket),
	};

	const blobs = new BlobService({
		spaceClient,
		polyfill: polyfillBlobSource(polyfillBlobs.index, polyfillBlobs.bucket, database),
		hosts: {
			hostFor: async (did) => (await identity.resolveDid(did)).pds ?? config.PDS_URL,
		},
		cache: new BlobCache({ maxBytes: config.BLOB_CACHE_MAX_BYTES }),
		...(config.BLOB_DISK_CACHE_MAX_BYTES > 0
			? {
					disk: new DiskVariantCache({
						directory: config.BLOB_DISK_CACHE_DIR,
						maxBytes: config.BLOB_DISK_CACHE_MAX_BYTES,
					}),
				}
			: {}),
		...(config.BLOB_DISK_ORIGINAL_MAX_BYTES > 0
			? {
					originals: new DiskOriginalCache({
						directory: join(config.BLOB_DISK_CACHE_DIR, "originals"),
						maxBytes: config.BLOB_DISK_ORIGINAL_MAX_BYTES,
					}),
				}
			: {}),
		...(config.BLOB_RENDER_CONCURRENCY
			? { renderConcurrency: config.BLOB_RENDER_CONCURRENCY }
			: {}),
	});

	const gifs = config.KLIPY_API_KEY ? createGifsClient({ apiKey: config.KLIPY_API_KEY }) : null;

	const previews = createPreviewCache<LinkEmbed>({
		maxEntries: PREVIEW_CACHE_MAX_ENTRIES,
		ttlMs: PREVIEW_CACHE_TTL_MS,
	});

	const linkEmbeds = createLinkEmbedResolver({
		cache: previews,
		log,
		stored: drizzleStoredPreviews(database),
		gifs,
	});

	const artwork = createTtlCache<ArtworkEntry>({
		maxEntries: ARTWORK_CACHE_MAX_ENTRIES,
		ttlMs: ARTWORK_CACHE_TTL_MS,
	});

	const games = createTtlCache<GameEntry>({
		maxEntries: GAME_CACHE_MAX_ENTRIES,
		ttlMs: GAME_CACHE_TTL_MS,
	});

	const videoArtwork = config.VIDEO_ARTWORK_ENABLED ? createVideoArtworkClient({ log }) : null;

	const voice =
		config.VOICE_ENABLED && config.ROLES.includes("voice")
			? await createVoiceSfu({
					listenIp: config.SFU_LISTEN_IP,
					rtcPort: config.SFU_RTC_PORT,
					iceServers: parseIceServers(config.SFU_ICE_SERVERS),
					initialAvailableOutgoingBitrate: config.SFU_INITIAL_OUTGOING_BITRATE,
					participantsPerWorker: config.SFU_PARTICIPANTS_PER_WORKER,
					...(config.SFU_WORKER_COUNT ? { workerCount: config.SFU_WORKER_COUNT } : {}),
					...(config.SFU_ANNOUNCED_IP ? { announcedIp: config.SFU_ANNOUNCED_IP } : {}),
				})
			: null;

	voice?.on("room-close-failed", ({ channel, error }) =>
		log.error({ channel, err: error }, "voice.roomCloseFailed"),
	);

	voice?.on("worker-died", ({ pid, error }) => log.error({ pid, err: error }, "voice.workerDied"));

	const didDocuments = buildDidDocuments(
		{ dids: config.appviewDids, publicUrl: config.PUBLIC_URL },
		keypair,
	);

	async function delegationFor(space: string): Promise<string | null> {
		const authority = authorityOf(space);

		if (!authority) return null;
		if (!(await credentials.has(authority))) return null;

		const host = await credentials.connect(authority);

		return host.pds.getDelegationToken(host.session, space);
	}

	const peers = createPeerStore(database);

	const declaredAppviews = createDeclaredStore({
		database,
		identity,
		clientFor: (endpoint) => credentials.clientFor(endpoint),
	});

	const spaceHosts = createSpaceHosts({
		database,
		identity,
		clientFor: (endpoint) => credentials.clientFor(endpoint),
		self: config.appviewDids,
	});

	const forwarder = createForwarder({
		mint: (audience, lxm) =>
			mintServiceAuth({ issuer: config.APPVIEW_DID, audience, lxm, keypair }),
		allowPrivateAddresses: config.NODE_ENV !== "production",
	});

	const remoteCommunities = createRemoteCommunities({
		hosts: spaceHosts,
		forward: forwarder,
	});

	const deliveries = createDeliveries({
		enabled: config.FEDERATION_ENABLED,
		self: config.appviewDids,
		database,
		declared: declaredAppviews,
		endpointFor: (appview) => identity.serviceEndpointFor(appview, "colibri_appview"),
		forward: forwarder,
		onDropped: (target, method, reason) =>
			log.info({ target, method, reason }, "federation.deliveryDropped"),
	});

	const nodeId = config.NODE_ID ?? `local-${randomUUID()}`;

	return {
		nodeId,
		drain: createDrainState(),
		clustered: Boolean(config.NODE_ID),
		registry: createRegistry(database),
		clusterConfig: createConfigStore(database, secrets),
		writeProxy: null as WriteProxy | null,
		voiceCalls: createVoiceCalls({
			database,
			nodeId,
			region: config.NODE_REGION,
		}),
		turn: turnCredentialsFor(config, log),
		announce: silentAnnouncer as Announcer,
		voiceRoster: emptyVoiceRoster as VoiceRoster,
		authzChanges: authzChanges as AuthzChanges,
		config,
		log,
		database,
		keypair,
		identity,
		serviceAuth,
		pds,
		admin,
		credentials,
		rateLimitKeys,
		rateLimitReporter,
		spaceHosts,
		forwarder,
		remoteCommunities,
		deliveries,
		peers,
		declaredAppviews,
		hostOAuth,
		hosts,
		spaceCredentials,
		notifyTokens,
		spaceClient,
		loader,
		writer,
		bridges,
		spaces,
		provisioner,
		projections,
		sync,
		blobs,
		polyfillBlobs,
		gifs,
		previews,
		linkEmbeds,
		artwork,
		games,
		videoArtwork,
		voice,
		didDocuments,
		close: async () => {
			await sync.stop();
			await voice?.close();
			await database.close();
		},
	};
};

export type { Logger };
