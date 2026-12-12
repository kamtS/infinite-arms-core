import type { ErrorRequestHandler, Request, RequestHandler, Response } from "express";
import { OrchestratorError } from "../orchestrator/state.js";

export class FactoryHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "FactoryHttpError";
  }
}

export function asyncRoute<Params>(handler: (req: Request<Params>, res: Response) => Promise<void>): RequestHandler<Params> {
  return (req, res, next) => { void handler(req, res).catch(next); };
}

export function notFound(entity: string): never {
  throw new FactoryHttpError(404, "not_found", `${entity} not found.`);
}

export const jsonErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const send = (status: number, code: string, message: string) =>
    res.status(status).json({ error: message, code, status });

  if (error instanceof FactoryHttpError ||
      (error instanceof OrchestratorError && error.status >= 400 && error.status < 500)) {
    send(error.status, error.code, error.message);
  } else if (error.type === "entity.parse.failed" || error instanceof URIError || error.status === 400) {
    send(400, "invalid_body", "Send a valid request.");
  } else if (error.type === "entity.too.large") {
    send(413, "invalid_body", "The request body is larger than 256 KB.");
  } else {
    send(500, "internal_error", "Infinite Arms could not complete the request.");
  }
};
