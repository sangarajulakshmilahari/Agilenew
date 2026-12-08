import mysql from "mysql2/promise";

let acarshPool: mysql.Pool | null = null;

function requiredEnv(name: "DB_HOST" | "DB_PORT" | "DB_USER" | "DB_PASSWORD" | "ACARSH_DB_NAME") {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name}_MISSING`);
  }
  return value;
}

export function getAcarshPool() {
  if (acarshPool) return acarshPool;

  const port = Number(requiredEnv("DB_PORT"));
  if (!Number.isInteger(port) || port <= 0) {
    throw new Error("DB_PORT_INVALID");
  }

  acarshPool = mysql.createPool({
    host: requiredEnv("DB_HOST"),
    port,
    user: requiredEnv("DB_USER"),
    password: requiredEnv("DB_PASSWORD"),
    database: requiredEnv("ACARSH_DB_NAME"),
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
  });

  return acarshPool;
}
