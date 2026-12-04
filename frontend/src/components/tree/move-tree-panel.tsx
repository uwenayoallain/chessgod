import { Card, CardBody, CardHeader } from '@/components/ui/card'
import { EmptyState } from '@/components/ui/empty-state'
import { PanelError } from '@/components/ui/panel-error'
import { PanelSkeleton } from '@/components/ui/panel-skeleton'
import { MoveRow } from '@/components/tree/move-row'
import { StatsBar } from '@/components/tree/stats-bar'
import { useOpeningTree } from '@/hooks/use-opening-tree'
import { plural } from '@/lib/plural'
import { useAppStore } from '@/store/app-store'

export function MoveTreePanel() {
  const currentFen = useAppStore((state) => state.currentFen)
  const colorFilter = useAppStore((state) => state.colorFilter)
  const timeClassFilter = useAppStore((state) => state.timeClassFilter)
  const pushPosition = useAppStore((state) => state.pushPosition)
  const { data, isLoading, isRefreshing, isPlaceholderData, error } = useOpeningTree(
    currentFen,
    colorFilter,
    timeClassFilter,
  )
  // A failed refresh of a position already listed keeps its list: the moves
  // shown are still this position's. Only a position with nothing of its own
  // to show (no data, or the previous position's held over) shows the error.
  const failedOutright = error != null && (data == null || isPlaceholderData)
  const refreshFailed = error != null && !failedOutright

  return (
    <Card>
      <CardHeader>
        <h2>Your games from here</h2>
        <div className="panel-header__meta">
          {isRefreshing ? <span className="refresh-badge">Updating</span> : null}
          {refreshFailed ? (
            <span className="muted" role="status" title={error.message}>
              Could not refresh
            </span>
          ) : null}
          <span className="muted">{plural(data?.total_games ?? 0, 'game')}</span>
        </div>
      </CardHeader>
      <CardBody className="column">
        {/* The bar's slot is always there, so it arriving (or the position
            having no games) never moves the rows below it. */}
        <div className="move-tree__stats">
          {data && data.total_games > 0 ? (
            <StatsBar whiteWins={data.white_wins} draws={data.draws} blackWins={data.black_wins} />
          ) : null}
        </div>

        {/* One reserved box for every state: skeleton, error, empty and the
            list, which scrolls inside it. The number of moves from a position
            is anywhere from none to thirty, and the box must not care. */}
        <div className="panel-region move-tree__region">
          {isLoading ? (
            <PanelSkeleton label="Loading moves from this position" rowHeight={56} rows={6} />
          ) : failedOutright ? (
            <PanelError error={error} what="your games from this position" />
          ) : data?.moves?.length === 0 ? (
            <EmptyState
              title="No games from this position"
              message="You have not reached this position before."
            />
          ) : (
            <div className="table-scroll--fill">
              {data?.moves?.map((move) => (
                <MoveRow
                  key={`${move.uci}-${move.resulting_fen}`}
                  move={move}
                  onSelect={(selected) =>
                    pushPosition(selected.resulting_fen, selected.san, selected.uci)
                  }
                />
              ))}
            </div>
          )}
        </div>
      </CardBody>
    </Card>
  )
}
