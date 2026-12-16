import fs from "fs";
import type { BootstrapStaticData } from "../bootstrapStatic/types.js";
import { RAW_BOOTSTRAP_STATIC_FILE } from "../file.helpers.js";
import { prisma } from "../database/client.js";

export const insertEvents = async () => {
  try {
    const rawData: BootstrapStaticData = fs.existsSync(
      RAW_BOOTSTRAP_STATIC_FILE,
    )
      ? JSON.parse(fs.readFileSync(RAW_BOOTSTRAP_STATIC_FILE, "utf8"))
      : {};

    if (rawData.total_players > 0) {
      await prisma.app_metadata.upsert({
        where: { key: "current_total_players" },
        update: { value: String(rawData.total_players) },
        create: {
          key: "current_total_players",
          value: String(rawData.total_players),
        },
      });
    }

    // Future events are deliberately absent from the playable range. Keep
    // just the next deadline so EO sampling can close before scoring starts.
    const current = rawData.events.find((event) => event.is_current);
    const next = rawData.events.find((event) => event.is_next);
    const key = "analytics_next_deadline";
    const value =
      current && next && next.id === current.id + 1
        ? [current.deadline_time_epoch, next.deadline_time_epoch].join(":")
        : "";
    await prisma.app_metadata.upsert({
      where: { key },
      update: { value },
      create: { key, value },
    });

    for (const event of rawData.events) {
      if (!event.finished && !event.is_current) break;
      await prisma.events.upsert({
        where: { id: event.id },
        update: {
          name: event.name,
          average_entry_score: event.average_entry_score,
          finished: event.finished,
          data_checked: event.data_checked,
          highest_scoring_entry: event.highest_scoring_entry,
          deadline_time_epoch: event.deadline_time_epoch,
          deadline_time_game_offset: event.deadline_time_game_offset,
          highest_score: event.highest_score,
          is_previous: event.is_previous,
          is_current: event.is_current,
          is_next: event.is_next,
          cup_leagues_created: event.cup_leagues_created,
          h2h_ko_matches_created: event.h2h_ko_matches_created,
          can_enter: event.can_enter,
          can_manage: event.can_manage,
          released: event.released,
          ranked_count: event.ranked_count,
          most_selected: event.most_selected,
          most_transferred_in: event.most_transferred_in,
          top_element: event.top_element,
          transfers_made: event.transfers_made,
          most_captained: event.most_captained,
          most_vice_captained: event.most_vice_captained,
          chip_plays: event.chip_plays,
        },
        create: {
          id: event.id,
          name: event.name,
          average_entry_score: event.average_entry_score,
          finished: event.finished,
          data_checked: event.data_checked,
          highest_scoring_entry: event.highest_scoring_entry,
          deadline_time_epoch: event.deadline_time_epoch,
          deadline_time_game_offset: event.deadline_time_game_offset,
          highest_score: event.highest_score,
          is_previous: event.is_previous,
          is_current: event.is_current,
          is_next: event.is_next,
          cup_leagues_created: event.cup_leagues_created,
          h2h_ko_matches_created: event.h2h_ko_matches_created,
          can_enter: event.can_enter,
          can_manage: event.can_manage,
          released: event.released,
          ranked_count: event.ranked_count,
          most_selected: event.most_selected,
          most_transferred_in: event.most_transferred_in,
          top_element: event.top_element,
          transfers_made: event.transfers_made,
          most_captained: event.most_captained,
          most_vice_captained: event.most_vice_captained,
          chip_plays: event.chip_plays,
        },
      });
    }
    console.info("Events populated successfully.");
  } catch (error) {
    console.error("Error inserting events:", error);
    throw error;
  }
};
