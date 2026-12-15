/** MAGFit `log.analyze` 结果（schema=1）中前端用到的字段；完整说明见 crates/logtools/src/magfit/mod.rs 头注释。 */
export interface MagfitFit {
  name: string;
  label?: string;
  motor?: string | null;
  motor_source?: string | null;
  valid?: boolean;
  values?: Record<string, number>;
  fitted?: Record<string, unknown> | null;
  mean_error?: number | null;
  max_error?: number | null;
  residual_rms?: number | null;
  points?: number;
  plot?: { error_mgauss?: (number | null)[]; field_length_mgauss?: (number | null)[] } | null;
  reason?: string;
  param_text?: string;
}

export interface MagfitOrientation {
  checked?: boolean;
  applicable?: boolean;
  reason?: string;
  current?: number | null;
  current_name?: string;
  current_label?: string;
  chosen?: number | null;
  fix_applied?: boolean;
  correct?: boolean | null;
  confident?: boolean | null;
  cost_ratio?: number | null;
  best?: number | null;
  best_name?: string;
  best_label?: string;
  best_error?: number | null;
  second_best?: number | null;
  second_best_name?: string;
  suggested?: number | null;
  suggested_label?: string;
  candidates?: { rotation: number; name: string; label: string; error: number }[];
}

export interface MagfitCompass {
  index: number;
  label?: string;
  present?: boolean;
  current_params?: Record<string, number | null>;
  sample_count?: number;
  coverage?: number;
  original?: { mean_error?: number | null } | null;
  orientation?: MagfitOrientation | null;
  fits?: MagfitFit[];
  plot?: {
    time_s?: number[];
    expected_field_length_mgauss?: number | null;
    expected_mgauss?: { x?: (number | null)[]; y?: (number | null)[]; z?: (number | null)[] };
    measured_orig_mgauss?: { x?: (number | null)[]; y?: (number | null)[]; z?: (number | null)[] };
  } | null;
  warnings?: string[];
}

export interface MagfitData {
  schema?: number;
  kind?: string;
  /** server 注入的当前日志文件名（用于识别「结果来自旧日志」） */
  log?: string;
  time?: { start_s?: number; end_s?: number; sample_start_s?: number; sample_end_s?: number };
  location?: { lat?: number; lon?: number; source?: string };
  earth_field?: {
    declination_deg?: number;
    inclination_deg?: number;
    intensity_gauss?: number;
    vector_mgauss?: number[];
  };
  attitude?: {
    source?: string;
    message?: string;
    label?: string;
    sample_count?: number;
    available?: { source: string; label: string }[];
  };
  compass_motct?: number | null;
  compasses?: MagfitCompass[];
  warnings?: string[];
  param_selection?: { compass: number; fit: string; motor: string | null }[];
  param_text?: string | null;
}
