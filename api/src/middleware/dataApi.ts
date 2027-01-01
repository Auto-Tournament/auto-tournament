/** The guard and the error shape of the Data API (`/api/data/v4`, services/dataApi). */
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { DataApiError, errorBody } from '../services/dataApi/format';
import { log } from '../utils/logger';
import { getBaseUrl } from '../utils/urlHelper';
import { checkAdminAccess } from './auth';

/**
 * Only for an admin's session, or an admin or read-only API token: the answers are in real time
 * (no spectator delay), like the webhooks. An integrator token is for its own endpoints only.
 */
export async function requireDataToken(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const access = await checkAdminAccess(req);
  if (access.ok) {
    next();
    return;
  }
  if (access.status === 500) log.error(access.logReason, access.cause as Error);
  else log.authFailed(req.path, access.logReason);
  res.status(access.status).json(errorBody(access.status, access.error));
}

type Handle = (req: Request, origin: string) => Promise<object>;

async function respond(handle: Handle, req: Request, res: Response): Promise<void> {
  try {
    res.json(await handle(req, getBaseUrl(req)));
  } catch (error) {
    if (error instanceof DataApiError) {
      res.status(error.status).json(errorBody(error.status, error.message));
      return;
    }
    log.error(`Data API: ${req.method} ${req.originalUrl.split('?')[0]}`, error as Error);
    res.status(500).json(errorBody(500, 'Something went wrong while reading this'));
  }
}

/** A handler that returns its answer; what it throws is answered as the Data API does. */
export function answer(handle: Handle): RequestHandler {
  return (req, res) => {
    void respond(handle, req, res);
  };
}
