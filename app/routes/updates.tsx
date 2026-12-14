/**
 * `/updates`: the version this deployment runs, newer releases with their
 * notes, and the guided upgrade. Admins only; opened from the profile menu
 * (and the release notice). `/settings/updates` redirects here.
 */

import { CircleArrowUp } from "lucide-react";
import { Navigate } from "react-router";
import DashboardLayout from "~/components/DashboardLayout";
import UpdatesSettings from "~/components/settings/UpdatesSettings";
import { PageContainer, PageHeader } from "~/components/ui/page";
import { useDashboardUser } from "~/queries/people";

export default function UpdatesPage() {
	const user = useDashboardUser();
	// Wait for the identity, so an admin's deep link doesn't bounce.
	if (user && user.role !== "admin") return <Navigate to="/" replace />;
	return (
		<DashboardLayout>
			<PageContainer narrow>
				<PageHeader icon={CircleArrowUp} title="Updates" description="The version you run, what's new, and how to upgrade." />
				{user ? <UpdatesSettings /> : null}
			</PageContainer>
		</DashboardLayout>
	);
}
