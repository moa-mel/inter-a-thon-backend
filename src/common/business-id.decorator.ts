import { createParamDecorator, ExecutionContext } from '@nestjs/common';

export const BusinessId = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  // Demo-only tenant selector. Replace with authenticated user's business membership.
  return ctx.switchToHttp().getRequest().headers['x-business-id'] as string | undefined;
});
