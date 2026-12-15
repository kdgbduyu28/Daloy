import { Navigate, Route, Routes } from "react-router-dom";
import { useAuth } from "./auth/AuthProvider";
import { ADMINS, ENGINEERS, EVERYONE, STAFF, homeFor } from "./auth/roles";
import { AppShell } from "./layout/AppShell";
import { RequireRole } from "./layout/RequireRole";
import { Waking } from "./layout/Waking";
import { Alerts } from "./pages/Alerts";
import { Audit } from "./pages/Audit";
import { Chaos } from "./pages/Chaos";
import { Connections } from "./pages/Connections";
import { DeadLetterDetail } from "./pages/DeadLetterDetail";
import { DeadLetters } from "./pages/DeadLetters";
import { Login } from "./pages/Login";
import { Mappings } from "./pages/Mappings";
import { OrderDetail } from "./pages/OrderDetail";
import { Orders } from "./pages/Orders";
import { Overview } from "./pages/Overview";
import { Stock } from "./pages/Stock";
import { Users } from "./pages/Users";
import { ApiKeys } from "./pages/ApiKeys";
import { Webhooks } from "./pages/Webhooks";
import type { Role } from "./api/types";
import type { ReactElement } from "react";

const guard = (roles: Role[], el: ReactElement) => <RequireRole roles={roles}>{el}</RequireRole>;

export function App() {
  const { me, loading, waking } = useAuth();
  if (waking) return <Waking />;
  if (loading) return null;

  return (
    <Routes>
      <Route path="/login" element={me ? <Navigate to={homeFor(me.role)} replace /> : <Login />} />
      <Route element={me ? <AppShell /> : <Navigate to="/login" replace />}>
        <Route index element={guard(STAFF, <Overview />)} />
        <Route path="orders" element={guard(EVERYONE, <Orders />)} />
        <Route path="orders/:id" element={guard(EVERYONE, <OrderDetail />)} />
        <Route path="stock" element={guard(EVERYONE, <Stock />)} />
        <Route path="dead-letters" element={guard(STAFF, <DeadLetters />)} />
        <Route path="dead-letters/:id" element={guard(STAFF, <DeadLetterDetail />)} />
        <Route path="alerts" element={guard(STAFF, <Alerts />)} />
        <Route path="connections" element={guard(STAFF, <Connections />)} />
        <Route path="mappings" element={guard(STAFF, <Mappings />)} />
        <Route path="chaos" element={guard(STAFF, <Chaos />)} />
        <Route path="audit" element={guard(ENGINEERS, <Audit />)} />
        <Route path="users" element={guard(ADMINS, <Users />)} />
        <Route path="webhooks" element={guard(EVERYONE, <Webhooks />)} />
        <Route path="api-keys" element={guard(ADMINS, <ApiKeys />)} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}
