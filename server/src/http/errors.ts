import type { ErrorRequestHandler } from "express";

export class FactoryHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "FactoryHttpError";
  }
}

export const jsonErrors: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  const send = (status: number, code: string, message: string) =>
    res.status(status).json({ error: message, code, status });

  if (error instanceof FactoryHttpError) {
    send(error.status, error.code, error.message);
  } else if (error.type === "entity.parse.failed" || error instanceof URIError || error.status === 400) {
    send(400, "invalid_body", "Send a valid request.");
  } else if (error.type === "entity.too.large") {
    send(413, "invalid_body", "The request body is larger than 256 KB.");
  } else {
    send(500, "internal_error", "Infinite Arms could not complete the request.");
  }
};
