import { Suspense } from "react";
import { SocialPage } from "@/features/social";

export default function Page() {
	return (
		<Suspense fallback={null}>
			<SocialPage />
		</Suspense>
	);
}
