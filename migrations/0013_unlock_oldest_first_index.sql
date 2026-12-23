-- Match tied unlock leaderboard ordering: oldest stored update first.
DROP INDEX IF EXISTS idx_leaderboard_page;
CREATE INDEX idx_leaderboard_page ON leaderboard_players (
  sets_unlocked DESC, updated_at ASC, player_name COLLATE NOCASE ASC, player_uuid ASC
);
