import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import type { UserRow } from "../api/types";
import { Badge, ErrorNote, Loading, PageHeader, TableWrap } from "../components/ui";
import { when } from "../lib/format";

export function Users() {
  const { data, error, isLoading } = useQuery({ queryKey: ["users"], queryFn: () => api<{ items: UserRow[] }>("/users") });
  return (
    <>
      <PageHeader title="Users" />
      <ErrorNote error={error} />
      {isLoading ? (
        <Loading />
      ) : (
        <TableWrap label="Users">
          <table className="table">
            <thead>
              <tr>
                <th>Email</th>
                <th>Role</th>
                <th>Brand</th>
                <th>Added</th>
              </tr>
            </thead>
            <tbody>
              {data?.items.map((u) => (
                <tr key={u.id}>
                  <td>{u.email}</td>
                  <td>
                    <Badge status={u.role} tone={u.role === "client" ? "neutral" : "info"} />
                  </td>
                  <td>{u.tenantName ?? "Pantalan staff"}</td>
                  <td className="whitespace-nowrap">{when(u.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </>
  );
}
