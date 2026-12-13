import { createComponentImplementation } from "@a2ui/react";
import {
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  useReactTable,
  type ColumnDef,
  type SortingState,
} from "@tanstack/react-table";
import { useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  formatCell,
  resolveRows,
  stabilize,
  toneText,
  type ColumnType,
  type Row,
  type StableCell,
} from "./logic";

const ColumnSchema = z.object({
  key: z.string(),
  label: z.string(),
  type: z.enum(["text", "number", "date", "status", "currency"]).optional(),
});

/**
 * `rows` accepts both server-legal shapes: a ready-made array, or the
 * `{ "@path": ... }` branch the binder resolves before the view sees it. A plain
 * `z.array` would reject the binding at validation time; the runtime narrowing
 * lives in `resolveRows`.
 */
const DataTableApi = {
  name: "DataTable",
  schema: z.object({
    columns: z.array(ColumnSchema),
    rows: z.union([
      z.array(z.record(z.string(), z.unknown())),
      z.object({ "@path": z.string() }),
    ]),
    rowAction: z
      .object({
        event: z.string(),
        idField: z.string().optional(),
      })
      .optional(),
    emptyText: z.string().optional(),
  }),
};

/**
 * Stable `data` and `columns` for TanStack.
 *
 * The renderer rebuilds every array and object of a resolved prop on each pass
 * (`toViewProps` maps arrays and objects), so `props.rows` and `props.columns`
 * are new identities even when nothing changed. TanStack keys its row models on
 * `data` identity and recomputes its state from it; with a new array per render
 * that cycle never settles, and a real click on a sort header pins the renderer
 * at a permanent re-render. A content signature restores the stability TanStack
 * requires of `data`. It costs one pass over the rows per commit, which is the
 * price of a table that does not spin.
 */
function useStable<T>(value: T): T {
  const cell = useRef<StableCell<T> | null>(null);
  const next = stabilize(cell.current, value);
  cell.current = next;
  return next.value;
}

/** TanStack's built-ins that match the column types the catalog declares. */
function sortFnFor(type: ColumnType | undefined): "alphanumeric" | "datetime" | "basic" {
  if (type === "number" || type === "currency") return "basic";
  if (type === "date") return "datetime";
  return "alphanumeric";
}

export const DataTable = createComponentImplementation(DataTableApi, ({ props, context }) => {
  const rows = useStable(resolveRows(props.rows));
  const columnSpecs = useStable(props.columns);
  const rowAction = props.rowAction;
  const [sorting, setSorting] = useState<SortingState>([]);

  const columns = useMemo<ColumnDef<Row>[]>(
    () =>
      columnSpecs.map((column) => ({
        id: column.key,
        accessorFn: (row: Row) => row[column.key],
        header: column.label,
        enableSorting: true,
        // A numeric or date column sorted alphanumerically puts "10" before "9",
        // which reads as a bug in the table rather than in the sort. The declared
        // column type is the only signal the surface gives, so it decides.
        sortingFn: sortFnFor(column.type),
        cell: (info) => {
          const formatted = formatCell(info.getValue(), column.type as ColumnType | undefined);
          if (typeof formatted === "string") {
            return (
              <span className="block max-w-[18rem] truncate" title={formatted}>
                {formatted}
              </span>
            );
          }
          return (
            <span className={`inline-flex items-center gap-2 text-sm ${toneText(formatted.tone)}`}>
              <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
              {formatted.label}
            </span>
          );
        },
      })),
    [columnSpecs],
  );

  const table = useReactTable({
    data: rows,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
    // Rows can share an id (two datasets, a duplicated sample): a bare id would
    // hand TanStack two rows with one key, so the index disambiguates it.
    getRowId: (row, index) => `${String(row[rowAction?.idField ?? "id"] ?? "row")}:${index}`,
  });

  if (rows.length === 0) {
    return (
      <div className="rounded-panel border border-line bg-panel p-6 text-sm text-muted">
        {props.emptyText ?? "No rows."}
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-panel border border-line bg-panel">
      <div className="max-h-[28rem] overflow-auto">
        <table className="w-full border-collapse text-left text-sm">
          <thead className="sticky top-0 z-10 bg-raised">
            {table.getHeaderGroups().map((headerGroup) => (
              <tr key={headerGroup.id}>
                {headerGroup.headers.map((header) => {
                  const sorted = header.column.getIsSorted();
                  return (
                    <th
                      key={header.id}
                      scope="col"
                      aria-sort={
                        header.column.getCanSort()
                          ? sorted === "asc"
                            ? "ascending"
                            : sorted === "desc"
                              ? "descending"
                              : "none"
                          : undefined
                      }
                      className="border-b border-line px-3 py-2 text-xs font-semibold uppercase tracking-wide text-muted"
                    >
                      {header.column.getCanSort() ? (
                        <button
                          type="button"
                          onClick={header.column.getToggleSortingHandler()}
                          className="flex min-h-6 items-center gap-1 rounded-control px-1.5 py-1 text-left hover:text-ink"
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                          <span aria-hidden="true" className="text-[0.65rem]">
                            {sorted === "asc" ? "▲" : sorted === "desc" ? "▼" : "↕"}
                          </span>
                        </button>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </th>
                  );
                })}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.map((row) => {
              const action = rowAction;
              const idValue = row.original[action?.idField ?? "id"];
              const emit = () => {
                if (action === undefined) return;
                void context.dispatchAction({
                  event: {
                    name: action.event,
                    context: idValue === undefined ? {} : { id: idValue },
                  },
                });
              };
              return (
                <tr
                  key={row.id}
                  onClick={action === undefined ? undefined : emit}
                  onKeyDown={
                    action === undefined
                      ? undefined
                      : (event) => {
                          if (event.key !== "Enter" && event.key !== " ") return;
                          event.preventDefault();
                          emit();
                        }
                  }
                  tabIndex={action === undefined ? undefined : 0}
                  className={
                    action === undefined
                      ? "border-b border-line/70 last:border-b-0"
                      : "cursor-pointer border-b border-line/70 last:border-b-0 hover:bg-raised focus-visible:bg-raised"
                  }
                >
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id} className="px-3 py-2 align-top text-ink">
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
});
