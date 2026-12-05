/**
 * An error with an HTTP status and a stable machine-readable code, raised by
 * services and turned into a JSON response by the API.
 */
export class ServiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new ServiceError(404, "not_found", `${what} not found`);
export const invalid = (message: string) => new ServiceError(400, "invalid_request", message);
export const unprocessable = (code: string, message: string) => new ServiceError(422, code, message);
export const conflict = (code: string, message: string) => new ServiceError(409, code, message);
