--
-- 再生履歴の保持期間（1年）を DB で管理する。
-- 1年より古い再生履歴を、毎日 DB のイベントで消す。バックエンドは消さない。
-- 新規の DB ではセットアップ（Docker の初期化・セットアップ画面）で作られる。
-- 既存の DB にはバックエンドが起動時に流す（backend-node/src/db/playHistoryRetention.js）。
-- バックエンドはこのファイルの内容から版の印を作ってイベントのコメントに入れ、印が違うときだけ流し直す。
-- 何度流しても同じ結果になる。イベントを動かすには event_scheduler を ON にする。
--

-- 旧イベント（履歴を TRUNCATE して全件を入れ直す）が残っていれば、スケジューラを ON にする前に消す。
DROP EVENT IF EXISTS manage_partitions_event;
DROP PROCEDURE IF EXISTS manage_partitions_and_compact_ids;

-- DROP してから CREATE すると、CREATE の権限が無いときに動いていた定義だけが消える。
-- CREATE OR REPLACE は作れるときだけ入れ替えるので、失敗しても前の定義が残る。
DELIMITER //

CREATE OR REPLACE PROCEDURE delete_expired_play_history()
BEGIN
  DECLARE v_cutoff DATE DEFAULT DATE_SUB(CURRENT_DATE(), INTERVAL 1 YEAR);
  DECLARE v_partitions TEXT DEFAULT NULL;
  -- バックエンドが日ごとのパーティションを足す処理と同じロックを取り、同時に表を変えない。
  DECLARE EXIT HANDLER FOR SQLEXCEPTION
  BEGIN
    DO RELEASE_LOCK('soundowl:play-history-partitions');
    RESIGNAL;
  END;

  IF GET_LOCK('soundowl:play-history-partitions', 30) = 1 THEN
    SET SESSION group_concat_max_len = 1048576;
    -- 上限が期限以前のパーティションは、中の行がすべて1年より古いので丸ごと外す。
    -- 最後のパーティションと MAXVALUE は外さない（履歴を書き込めなくなるため）。
    SELECT GROUP_CONCAT(p.PARTITION_NAME ORDER BY p.PARTITION_ORDINAL_POSITION)
      INTO v_partitions
      FROM information_schema.PARTITIONS p
      WHERE p.TABLE_SCHEMA = DATABASE()
        AND p.TABLE_NAME = 'sound_play_history'
        AND p.PARTITION_NAME IS NOT NULL
        AND p.PARTITION_DESCRIPTION <> 'MAXVALUE'
        AND CAST(p.PARTITION_DESCRIPTION AS UNSIGNED) <= TO_DAYS(v_cutoff)
        AND p.PARTITION_ORDINAL_POSITION < (
          SELECT MAX(last_p.PARTITION_ORDINAL_POSITION)
            FROM information_schema.PARTITIONS last_p
            WHERE last_p.TABLE_SCHEMA = DATABASE() AND last_p.TABLE_NAME = 'sound_play_history'
        );
    IF v_partitions IS NOT NULL THEN
      SET @soundowl_drop_expired = CONCAT('ALTER TABLE sound_play_history DROP PARTITION ', v_partitions);
      PREPARE soundowl_drop_stmt FROM @soundowl_drop_expired;
      EXECUTE soundowl_drop_stmt;
      DEALLOCATE PREPARE soundowl_drop_stmt;
    END IF;
    -- 期限をまたぐパーティションに残る1年より古い行を消す。TRUNCATE や再採番はしない。
    DELETE FROM sound_play_history WHERE play_date < v_cutoff;
    DO RELEASE_LOCK('soundowl:play-history-partitions');
  END IF;
END //

DELIMITER ;

CREATE OR REPLACE EVENT delete_expired_play_history_event
  ON SCHEDULE EVERY 1 DAY
  STARTS TIMESTAMP(CURRENT_DATE() + INTERVAL 1 DAY, '03:00:00')
  ON COMPLETION PRESERVE
  DO CALL delete_expired_play_history();
