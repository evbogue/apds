AndFS streaming implementation from evbogue/andfs commit `43d78b7d1d872824df773893f53787a2a7bcb37f`.
The standalone browser convenience entry points are omitted because they
load APDS from a CDN. ANBot supplies its existing durable byte store to
`createAndFS` pending the APDS storage migration.
