/** The admin licence banner under the top bar, beside the deliverability one: free trial, failing check-in, or a moved deployment. */

import { useDashboardUser } from "~/queries/people";
import { useLicence } from "~/queries/licence";
import { LicenceGraceBanner, LicenceMovedBanner, LicenceTrialBanner } from "./LicenceParts";

export default function LicenceBanner() {
	const isAdmin = useDashboardUser()?.role === "admin";
	const { data } = useLicence(isAdmin);
	if (!isAdmin || !data) return null;
	if (data.status === "trial") return <LicenceTrialBanner view={data} strip />;
	if (data.status === "grace") return <LicenceGraceBanner view={data} strip />;
	if (data.movedFrom) return <LicenceMovedBanner view={data} strip />;
	return null;
}
