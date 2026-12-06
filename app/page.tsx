import { connection } from "next/server";
import Table from "./table";

export default async function Page() {
  await connection();
  return <Table />;
}
