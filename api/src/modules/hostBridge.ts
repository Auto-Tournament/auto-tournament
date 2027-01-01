/**
 * The platform's live core modules, handed to code modules' server halves
 * (DESIGN-modules §10.3). See `hostModules.ts` for why and for the list.
 *
 * A module bundle reads `globalThis.__AT_HOST__.module('utils/logger')` where
 * its source said `import { log } from '../../utils/logger'`, and gets this
 * process's own instance: the pool `db.init()` opened, the socket server the
 * app started. Each export is a getter, so a binding the core reassigns is
 * read as it is now, like an ES module's live binding.
 *
 * Installed at boot, before the first disk module is imported.
 */

import * as configDataDir from '../config/dataDir';
import * as configDatabase from '../config/database';
import * as configPublicPaths from '../config/publicPaths';
import * as configTrustProxy from '../config/trustProxy';
import * as coreAllocationQueue from '../core/allocationQueue';
import * as coreMatchLifecycle from '../core/matchLifecycle';
import * as coreScheduler from '../core/scheduler';
import * as middlewareAuth from '../middleware/auth';
import * as middlewareServerAuth from '../middleware/serverAuth';
import * as adminCallService from '../services/adminCallService';
import * as adminListEvents from '../services/adminListEvents';
import * as licenseGate from '../services/license/gate';
import * as licenseServiceModule from '../services/license/licenseService';
import * as matchConfigFetchTracker from '../services/matchConfigFetchTracker';
import * as matchHolds from '../services/matchHolds';
import * as adminCallTypes from '../types/adminCall.types';
import * as matchLiveStatsService from '../services/matchLiveStatsService';
import * as matchTimes from '../services/matchTimes';
import * as matchViewer from '../services/matchViewer';
import * as matchMapResultService from '../services/matchMapResultService';
import * as matchTerminationService from '../services/matchTerminationService';
import * as playerConnectionService from '../services/playerConnectionService';
import * as matchNotices from '../services/matchNotices';
import * as notificationService from '../services/notificationService';
import * as adminNoticeService from '../services/adminNoticeService';
import * as gameEvents from '../services/gameEvents';
import * as gameReadiness from '../services/gameReadiness';
import * as scoreboardRatings from '../services/scoreboardRatings';
import * as settingsService from '../services/settingsService';
import * as shuffleTournamentService from '../services/shuffleTournamentService';
import * as tournamentSignupService from '../services/tournamentSignupService';
import * as matchLineups from '../services/matchLineups';
import * as walkoverOffers from '../services/walkoverOffers';
import * as socketService from '../services/socketService';
import * as adminSteamIds from '../utils/adminSteamIds';
import * as cs2Version from '../utils/cs2Version';
import * as eventLogger from '../utils/eventLogger';
import * as logger from '../utils/logger';
import * as secretBox from '../utils/secretBox';
import * as matchIntegration from '../utils/matchIntegration';
import * as matchStatusHelpers from '../utils/matchStatusHelpers';
import * as playerTransform from '../utils/playerTransform';
import * as pluginServerReplies from '../utils/pluginServerReplies';
import * as publicOrigin from '../utils/publicOrigin';
import * as serverAttribution from '../utils/serverAttribution';
import * as settingFields from '../utils/settingFields';
import * as simulationTimescale from '../utils/simulationTimescale';
import * as tournamentRow from '../utils/tournamentRow';
import * as tournamentStarted from '../utils/tournamentStarted';
import * as earlierMatch from '../utils/earlierMatch';
import * as viewerIdentity from '../utils/viewerIdentity';
import { HOST_GLOBAL, HOST_MODULES } from './hostModules';
import { SERVER_API_VERSION } from './version';

const MODULES: Record<string, object> = {
  'config/dataDir': configDataDir,
  'config/database': configDatabase,
  'config/publicPaths': configPublicPaths,
  'config/trustProxy': configTrustProxy,
  'core/allocationQueue': coreAllocationQueue,
  'core/matchLifecycle': coreMatchLifecycle,
  'core/scheduler': coreScheduler,
  'middleware/auth': middlewareAuth,
  'middleware/serverAuth': middlewareServerAuth,
  'services/adminCallService': adminCallService,
  'services/adminListEvents': adminListEvents,
  'services/license/gate': licenseGate,
  'services/license/licenseService': licenseServiceModule,
  'services/matchConfigFetchTracker': matchConfigFetchTracker,
  'services/matchHolds': matchHolds,
  'services/matchLiveStatsService': matchLiveStatsService,
  'services/matchMapResultService': matchMapResultService,
  'services/matchTimes': matchTimes,
  'services/matchViewer': matchViewer,
  'services/matchTerminationService': matchTerminationService,
  'services/playerConnectionService': playerConnectionService,
  'services/matchNotices': matchNotices,
  'services/notificationService': notificationService,
  'services/adminNoticeService': adminNoticeService,
  'services/gameEvents': gameEvents,
  'services/gameReadiness': gameReadiness,
  'services/scoreboardRatings': scoreboardRatings,
  'services/settingsService': settingsService,
  'services/shuffleTournamentService': shuffleTournamentService,
  'services/tournamentSignupService': tournamentSignupService,
  'services/matchLineups': matchLineups,
  'services/walkoverOffers': walkoverOffers,
  'services/socketService': socketService,
  'types/adminCall.types': adminCallTypes,
  'utils/adminSteamIds': adminSteamIds,
  'utils/cs2Version': cs2Version,
  'utils/eventLogger': eventLogger,
  'utils/logger': logger,
  'utils/matchIntegration': matchIntegration,
  'utils/matchStatusHelpers': matchStatusHelpers,
  'utils/playerTransform': playerTransform,
  'utils/pluginServerReplies': pluginServerReplies,
  'utils/publicOrigin': publicOrigin,
  'utils/secretBox': secretBox,
  'utils/serverAttribution': serverAttribution,
  'utils/settingFields': settingFields,
  'utils/simulationTimescale': simulationTimescale,
  'utils/tournamentRow': tournamentRow,
  'utils/tournamentStarted': tournamentStarted,
  'utils/earlierMatch': earlierMatch,
  'utils/viewerIdentity': viewerIdentity,
};

/** The names the bridge exports, for the spec that keeps it and the list equal. */
export function bridgedModuleNames(): string[] {
  return Object.keys(MODULES).sort();
}

const exposed = new Map<string, object>();

/**
 * A module as a bundle sees it: an `__esModule` object whose every export is
 * a getter onto the platform's own namespace.
 */
function expose(name: string): object {
  const cached = exposed.get(name);
  if (cached) return cached;
  const namespace: object | undefined = MODULES[name];
  if (!namespace || !HOST_MODULES.includes(name)) {
    throw new Error(
      `A code module imported the platform's '${name}', which this platform does not share with modules (server API ${SERVER_API_VERSION}).`
    );
  }
  const view = {};
  Object.defineProperty(view, '__esModule', { value: true });
  for (const key of Object.keys(namespace)) {
    if (key === '__esModule') continue;
    Object.defineProperty(view, key, { enumerable: true, get: () => Reflect.get(namespace, key) });
  }
  Object.freeze(view);
  exposed.set(name, view);
  return view;
}

export interface HostBridge {
  serverApi: string;
  module(name: string): object;
}

/** Put the bridge where module bundles look for it. Idempotent. */
export function installHostBridge(): void {
  const target = globalThis as typeof globalThis & Record<string, HostBridge | undefined>;
  if (target[HOST_GLOBAL]) return;
  target[HOST_GLOBAL] = Object.freeze({ serverApi: SERVER_API_VERSION, module: expose });
}
