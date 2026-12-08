import type { RowDataPacket } from "mysql2";
import { getAcarshPool } from "@/config/acarshDb";

export type AcarshActor = {
  userId: number;
  roleId: 1 | 2;
  username: string;
};

type AcarshUserRow = RowDataPacket & {
  UserId: number;
  RoleId: number;
  UserName: string | null;
};

export class AcarshIdentityError extends Error {
  constructor(public readonly code: "ACARSH_USER_NOT_FOUND" | "ACARSH_ROLE_UNSUPPORTED") {
    super(code);
    this.name = "AcarshIdentityError";
  }
}

export async function resolveAcarshActor(keycloakId: string): Promise<AcarshActor> {
  const [rows] = await getAcarshPool().execute<AcarshUserRow[]>(
    `
      SELECT UserId, RoleId, UserName
      FROM users
      WHERE KeycloakId = ?
      LIMIT 1
    `,
    [keycloakId],
  );

  const user = rows[0];
  if (!user) {
    throw new AcarshIdentityError("ACARSH_USER_NOT_FOUND");
  }

  const roleId = Number(user.RoleId);
  if (roleId !== 1 && roleId !== 2) {
    throw new AcarshIdentityError("ACARSH_ROLE_UNSUPPORTED");
  }

  return {
    userId: Number(user.UserId),
    roleId,
    username: String(user.UserName ?? "").trim(),
  };
}
