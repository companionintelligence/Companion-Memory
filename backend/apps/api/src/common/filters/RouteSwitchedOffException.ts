import { NotFoundException } from '@nestjs/common';

/**
 * Thrown by a route whose feature switch is off. GlobalExceptionsFilter answers it the way Nest answers an
 * address with no route at all, `Cannot <method> <url>`, so a route that is switched off reads the same as
 * one this build doesn't have. Outside an HTTP request it is a plain 404.
 */
export class RouteSwitchedOffException extends NotFoundException {
  constructor() {
    super();
  }
}
