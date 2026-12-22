import { Center, DirectionProvider, Loader, MantineProvider, useDirection } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { BrowserRouter, Navigate, Outlet, Route, Routes, useLocation } from "react-router-dom";

import { ME_KEY, useMe } from "./api/auth";
import { isApiError } from "./api/client";
import { Layout } from "./components/Layout";
import i18n, { directionOf } from "./i18n";
import { BackupHistoryPage } from "./pages/BackupHistoryPage";
import { BackupSettingsPage } from "./pages/BackupSettingsPage";
import { InstanceDetailPage } from "./pages/InstanceDetailPage";
import { InstanceFormPage } from "./pages/InstanceFormPage";
import { InstancesPage } from "./pages/InstancesPage";
import { LoginPage } from "./pages/LoginPage";
import { NotFoundPage } from "./pages/NotFoundPage";
import { SchedulesPage } from "./pages/SchedulesPage";
import { ServersPage } from "./pages/ServersPage";
import { HelpPage } from "./pages/HelpPage";
import { AccountPage } from "./pages/AccountPage";
import { BotsPage } from "./pages/BotsPage";
import { ContainersPage } from "./pages/ContainersPage";
import { ProjectDetailPage } from "./pages/ProjectDetailPage";
import { ProjectFormPage } from "./pages/ProjectFormPage";
import { ProjectsPage } from "./pages/ProjectsPage";
import { NotificationsPage } from "./pages/NotificationsPage";
import { OverviewPage } from "./pages/OverviewPage";
import { S3Page } from "./pages/S3Page";
import { WebServersPage } from "./pages/WebServersPage";
import { ApiAccessPage } from "./pages/ApiAccessPage";
import { UsersPage } from "./pages/UsersPage";
import { notifications } from "@mantine/notifications";
import { cssVariablesResolver, theme } from "./theme/theme";

export function createQueryClient(): QueryClient {
  // Any request that finds the session gone sends the admin back to the login page.
  const onError = (error: unknown) => {
    if (isApiError(error, "permission_denied")) {
      // The menu hides what a user may not do; this catches what slipped through.
      notifications.show({
        id: "permission-denied",
        color: "orange",
        message: i18n.t("errors.permission_denied"),
      });
      return;
    }
    if (!isApiError(error, "not_authenticated")) return;
    if (queryClient.getQueryData(ME_KEY) === null) return;
    queryClient.clear();
    queryClient.setQueryData(ME_KEY, null);
    notifications.show({ color: "orange", message: i18n.t("auth.sessionExpired") });
  };
  const queryClient: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: {
      queries: {
        retry: (count, error) => !isApiError(error) && count < 2,
        refetchOnWindowFocus: false,
      },
    },
  });
  return queryClient;
}

function DirectionSync() {
  const { i18n: i18nInstance } = useTranslation();
  const { setDirection } = useDirection();
  useEffect(() => {
    setDirection(directionOf(i18nInstance.language));
  }, [i18nInstance.language, setDirection]);
  return null;
}

function RequireAuth() {
  const { t } = useTranslation();
  const me = useMe();
  const location = useLocation();
  if (me.isPending) {
    return (
      <Center mih="100vh" aria-label={t("common.loading")}>
        <Loader />
      </Center>
    );
  }
  if (!me.data) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  return <Outlet />;
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth />}>
        <Route element={<Layout />}>
          <Route path="/" element={<Navigate to="/overview" replace />} />
          <Route path="/overview" element={<OverviewPage />} />
          <Route path="/instances" element={<InstancesPage />} />
          <Route path="/instances/new" element={<InstanceFormPage />} />
          <Route path="/instances/:id" element={<InstanceDetailPage />} />
          <Route path="/instances/:id/edit" element={<InstanceFormPage />} />
          <Route path="/backups" element={<BackupHistoryPage />} />
          <Route path="/schedules" element={<SchedulesPage />} />
          <Route path="/notifications" element={<NotificationsPage />} />
          <Route path="/bots" element={<BotsPage />} />
          <Route path="/servers" element={<ServersPage />} />
          <Route path="/containers" element={<ContainersPage />} />
          <Route path="/webservers" element={<WebServersPage />} />
          <Route path="/s3" element={<S3Page />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/new" element={<ProjectFormPage />} />
          <Route path="/projects/:id" element={<ProjectDetailPage />} />
          <Route path="/projects/:id/edit" element={<ProjectFormPage />} />
          <Route path="/account" element={<AccountPage />} />
          <Route path="/api-access" element={<ApiAccessPage />} />
          <Route path="/users" element={<UsersPage />} />
          <Route path="/help" element={<HelpPage />} />
          <Route path="/help/:articleId" element={<HelpPage />} />
          <Route path="/settings/backups" element={<BackupSettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  );
}

export function App() {
  const [queryClient] = useState(createQueryClient);
  return (
    <DirectionProvider initialDirection={directionOf(i18n.language)} detectDirection={false}>
      <MantineProvider
        theme={theme}
        cssVariablesResolver={cssVariablesResolver}
        forceColorScheme="dark"
      >
        <DirectionSync />
        <Notifications position="top-center" />
        <QueryClientProvider client={queryClient}>
          <BrowserRouter>
            <AppRoutes />
          </BrowserRouter>
        </QueryClientProvider>
      </MantineProvider>
    </DirectionProvider>
  );
}
