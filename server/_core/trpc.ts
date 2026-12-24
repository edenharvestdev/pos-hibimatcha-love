import type { AppErrorCode } from "@shared/appErrors";
import { NOT_ADMIN_ERR_MSG, UNAUTHED_ERR_MSG } from "@shared/const";
import { initTRPC, TRPCError } from "@trpc/server";
import superjson from "superjson";
import type { TrpcContext } from "./context";

class AppErrorCause extends Error {
  constructor(readonly appCode: AppErrorCode) {
    super(appCode);
  }
}

export function appError(code: TRPCError["code"], appCode: AppErrorCode, message: string): TRPCError {
  return new TRPCError({ code, message, cause: new AppErrorCause(appCode) });
}

const t = initTRPC.context<TrpcContext>().create({
  transformer: superjson,
  errorFormatter({ shape, error }) {
    if (!(error.cause instanceof AppErrorCause)) return shape;
    return { ...shape, data: { ...shape.data, appCode: error.cause.appCode } };
  },
});

export const router = t.router;
export const publicProcedure = t.procedure;

// Manus OAuth user (kept for backward compat)
const requireUser = t.middleware(async ({ ctx, next }) => {
  if (!ctx.user) throw new TRPCError({ code: "UNAUTHORIZED", message: UNAUTHED_ERR_MSG });
  return next({ ctx: { ...ctx, user: ctx.user } });
});

export const protectedProcedure = t.procedure.use(requireUser);

export const adminProcedure = t.procedure.use(
  t.middleware(async ({ ctx, next }) => {
    if (!ctx.user || ctx.user.role !== "admin")
      throw new TRPCError({ code: "FORBIDDEN", message: NOT_ADMIN_ERR_MSG });
    return next({ ctx: { ...ctx, user: ctx.user } });
  })
);

// POS/Backoffice staff procedures
const requireStaff = t.middleware(async ({ ctx, next }) => {
  if (!ctx.staff)
    throw new TRPCError({ code: "UNAUTHORIZED", message: "Staff authentication required" });
  return next({ ctx: { ...ctx, staff: ctx.staff } });
});

export const staffProcedure = t.procedure.use(requireStaff);

export const staffAdminProcedure = t.procedure.use(
  t.middleware(async ({ ctx, next }) => {
    if (!ctx.staff)
      throw new TRPCError({ code: "UNAUTHORIZED", message: "Staff authentication required" });
    if (ctx.staff.role !== "staff_admin" && ctx.staff.role !== "super_admin")
      throw new TRPCError({ code: "FORBIDDEN", message: "Branch admin access required" });
    return next({ ctx: { ...ctx, staff: ctx.staff } });
  })
);

export const superAdminProcedure = t.procedure.use(
  t.middleware(async ({ ctx, next }) => {
    if (!ctx.staff)
      throw new TRPCError({ code: "UNAUTHORIZED", message: "Staff authentication required" });
    if (ctx.staff.role !== "super_admin")
      throw new TRPCError({ code: "FORBIDDEN", message: "Super admin access required" });
    return next({ ctx: { ...ctx, staff: ctx.staff } });
  })
);
