import { useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { fetchOrganization } from '@/api/organizations';
import ResourceProblem from '@/components/ui/ResourceProblem';
import PageLoader from '@/components/ui/PageLoader';
import StatisticsView from '@/components/stats/StatisticsView';
import { isNotFoundError } from '@/lib/apiErrors';

/** The statistics of the whole organization. */
export default function StatisticsPage() {
  const { orgSlug } = useParams<{ orgSlug: string }>();
  const {
    data: org,
    isLoading,
    error,
    refetch,
  } = useQuery({
    queryKey: ['organization', orgSlug],
    queryFn: () => fetchOrganization(orgSlug!),
    enabled: !!orgSlug,
  });

  if (isLoading) return <PageLoader />;
  // A missing, inaccessible or malformed organization shows a problem page,
  // not all-zero statistics as if the organization existed and were empty.
  if (!org || isNotFoundError(error))
    return <ResourceProblem kind="organization" error={error} onRetry={() => void refetch()} />;

  return (
    <div className="mx-auto max-w-6xl">
      <StatisticsView
        org={org}
        orgSlug={orgSlug}
        title={
          <h2 className="section-heading text-base truncate" title={org.name}>
            Organization statistics
          </h2>
        }
      />
    </div>
  );
}
