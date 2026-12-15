/** 原生分析工具共用图表的数据形状（AnalysisChart.svelte）。 */
export interface AnalysisChartSeries {
  name: string;
  /** 与 y 等长；省略 = 用下标 */
  x?: number[];
  y: (number | null)[];
  color?: string;
  /** line = 折线（默认）；dots = 仅散点 */
  kind?: 'line' | 'dots';
}
