// Every control is sized and coloured as on the design's Controls sheet: buttons 24, 28 and 32px,
// hairline fields, 6px corners, Tabler icons at a 1.75 stroke. Colours come from main.css tokens.
const field = {
  variant: 'text-(--text) bg-(--input) ring ring-inset ring-(--border-input)',
  focus: 'focus-visible:ring-1 focus-visible:ring-(--border-strong) focus:outline-none',
  sizes: {
    sm: {
      base: 'h-7 px-2 py-0 text-[12.5px] gap-2',
      leading: 'ps-2',
      trailing: 'pe-2',
      leadingIcon: 'size-3.5',
      trailingIcon: 'size-3',
    },
    md: {
      base: 'h-8 px-2.5 py-0 text-[13px] gap-2',
      leading: 'ps-2.5',
      trailing: 'pe-2.5',
      leadingIcon: 'size-3.5',
      trailingIcon: 'size-3',
    },
  },
};
const menu = {
  content: 'bg-(--raised) shadow-(--shadow) ring-0 rounded-lg',
  item: 'min-h-7 items-center text-(--text) before:inset-0 before:rounded-sm data-highlighted:not-data-disabled:before:bg-(--hover) data-highlighted:not-data-disabled:text-(--text)',
  itemLeadingIcon: 'text-(--icon)',
  itemDescription: 'text-[11.5px] leading-4 text-(--text-3)',
  separator: 'mx-0.5 my-1 bg-(--border)',
};
// Set per size, since Nuxt UI's own sizes override anything set in `slots`.
const menuSize = {
  item: 'px-2 py-1 gap-2 text-[12.5px]',
  itemLeadingIcon: 'size-3.5',
  itemTrailingIcon: 'size-3.5',
};
const selectSizes = {
  sm: { ...field.sizes.sm, ...menuSize },
  md: { ...field.sizes.md, ...menuSize },
};

export default defineAppConfig({
  ui: {
    // The primary color itself is set in main.css: the design's near-white has no shades.
    colors: { primary: 'zinc', neutral: 'zinc', warning: 'amber' },
    // Tabler only, so every icon shares one stroke style.
    icons: {
      arrowDown: 'i-tabler-arrow-down',
      arrowLeft: 'i-tabler-arrow-left',
      arrowRight: 'i-tabler-arrow-right',
      arrowUp: 'i-tabler-arrow-up',
      caution: 'i-tabler-alert-circle',
      check: 'i-tabler-check',
      chevronDoubleLeft: 'i-tabler-chevrons-left',
      chevronDoubleRight: 'i-tabler-chevrons-right',
      chevronDown: 'i-tabler-chevron-down',
      chevronLeft: 'i-tabler-chevron-left',
      chevronRight: 'i-tabler-chevron-right',
      chevronUp: 'i-tabler-chevron-up',
      close: 'i-tabler-x',
      copy: 'i-tabler-copy',
      copyCheck: 'i-tabler-copy-check',
      dark: 'i-tabler-moon',
      drag: 'i-tabler-grip-vertical',
      edit: 'i-tabler-pencil',
      ellipsis: 'i-tabler-dots',
      error: 'i-tabler-circle-x',
      external: 'i-tabler-arrow-up-right',
      eye: 'i-tabler-eye',
      eyeOff: 'i-tabler-eye-off',
      file: 'i-tabler-file',
      folder: 'i-tabler-folder',
      folderOpen: 'i-tabler-folder-open',
      hash: 'i-tabler-hash',
      info: 'i-tabler-info-circle',
      light: 'i-tabler-sun',
      loading: 'i-tabler-loader-2',
      menu: 'i-tabler-menu-2',
      minus: 'i-tabler-minus',
      panelClose: 'i-tabler-layout-sidebar-left-collapse',
      panelOpen: 'i-tabler-layout-sidebar-left-expand',
      plus: 'i-tabler-plus',
      reload: 'i-tabler-rotate',
      search: 'i-tabler-search',
      stop: 'i-tabler-player-stop-filled',
      star: 'i-tabler-star',
      success: 'i-tabler-circle-check',
      system: 'i-tabler-device-desktop',
      tip: 'i-tabler-bulb',
      trash: 'i-tabler-trash',
      upload: 'i-tabler-upload',
      warning: 'i-tabler-alert-triangle',
    },
    button: {
      slots: {
        base: 'justify-center whitespace-nowrap disabled:cursor-default aria-disabled:cursor-default disabled:opacity-45 aria-disabled:opacity-45 transition-[box-shadow,background-color,color,transform,filter]',
        leadingIcon: 'size-3.5',
        trailingIcon: 'size-3.5',
      },
      variants: {
        size: {
          xs: { base: 'h-6 px-2 py-0 text-[12px] gap-1.5' },
          sm: { base: 'h-7 px-2.5 py-0 text-[12.5px] gap-1.5' },
          md: { base: 'h-8 px-3 py-0 text-[13px] gap-1.5' },
        },
      },
      compoundVariants: [
        {
          color: 'primary',
          variant: 'solid',
          class:
            'tp-primary bg-(--primary) text-(--on-primary) hover:bg-(--primary) active:bg-(--primary) disabled:bg-(--primary) aria-disabled:bg-(--primary)',
        },
        {
          color: 'warning',
          variant: 'solid',
          class:
            'tp-primary bg-(--warn-fill) text-[#1e1e21] hover:bg-(--warn-fill) active:bg-(--warn-fill)',
        },
        {
          color: 'neutral',
          variant: 'soft',
          class:
            'bg-(--btn2) text-(--text) hover:bg-(--btn2) active:bg-(--btn2) disabled:bg-(--btn2) aria-disabled:bg-(--btn2)',
        },
        {
          color: 'neutral',
          variant: 'outline',
          class:
            'bg-(--input) text-(--text) ring-(--border-input) hover:bg-(--input) active:bg-(--input)',
        },
        {
          color: 'neutral',
          variant: 'ghost',
          class: 'text-(--text-2) hover:bg-transparent active:bg-transparent',
        },
        {
          color: 'neutral',
          variant: 'link',
          class: 'text-(--text-2) hover:text-(--text) active:text-(--text)',
        },
        {
          color: 'error',
          variant: 'ghost',
          class: 'text-(--danger) hover:bg-transparent active:bg-transparent',
        },
        { color: 'neutral', variant: 'ghost', square: true, class: 'text-(--icon)' },
        { square: true, size: 'xs', class: { base: 'size-6 p-0', leadingIcon: 'size-3.5' } },
        { square: true, size: 'sm', class: { base: 'size-7 p-0', leadingIcon: 'size-3.75' } },
        { square: true, size: 'md', class: { base: 'size-8 p-0', leadingIcon: 'size-4' } },
      ],
      defaultVariants: { size: 'sm' },
    },
    input: {
      slots: {
        base: 'rounded-md placeholder:text-(--text-3) disabled:opacity-45',
        leadingIcon: 'text-(--text-3)',
        trailingIcon: 'text-(--text-3)',
      },
      variants: { size: field.sizes, variant: { outline: field.variant } },
      compoundVariants: [{ variant: 'outline', class: field.focus }],
      defaultVariants: { size: 'sm' },
    },
    textarea: {
      slots: {
        base: 'rounded-md px-2.5 py-1.5 text-[13px] leading-5 placeholder:text-(--text-3) disabled:opacity-45',
      },
      variants: { variant: { outline: field.variant } },
      compoundVariants: [{ variant: 'outline', class: field.focus }],
    },
    select: {
      slots: {
        ...menu,
        base: 'rounded-md',
        trailingIcon: 'text-(--text-3)',
        placeholder: 'text-(--text-3)',
      },
      variants: {
        size: selectSizes,
        variant: { outline: field.variant, ghost: 'bg-transparent text-(--text-2)' },
      },
      compoundVariants: [{ variant: 'outline', class: field.focus }],
      defaultVariants: { size: 'sm' },
    },
    selectMenu: {
      slots: {
        ...menu,
        base: 'rounded-md',
        trailingIcon: 'text-(--text-3)',
        placeholder: 'text-(--text-3)',
      },
      variants: {
        size: selectSizes,
        variant: {
          outline: field.variant,
          ghost: 'bg-transparent text-(--text-2) hover:bg-transparent',
        },
      },
      compoundVariants: [{ variant: 'outline', class: field.focus }],
      defaultVariants: { size: 'sm' },
    },
    dropdownMenu: {
      slots: { ...menu, group: 'p-1' },
      variants: { size: { md: { ...menuSize, label: 'px-2 py-1 gap-2 text-[12.5px]' } } },
      compoundVariants: [
        {
          color: 'error',
          class: { item: 'data-highlighted:not-data-disabled:text-(--danger)' },
        },
      ],
    },
    // A chat's right-click menu, as on the design: one 168px panel, hairline border, 28px rows.
    contextMenu: {
      slots: {
        content:
          'w-42 min-w-0 p-1 bg-(--raised) border border-(--border) ring-0 shadow-(--shadow-sm) rounded-lg',
        viewport: 'divide-y-0',
        group: 'p-0',
        separator: 'mx-0 my-1 h-px bg-(--border)',
        item: 'items-center text-(--text) before:inset-0 before:rounded-[5px] data-highlighted:not-data-disabled:before:bg-(--hover) data-highlighted:not-data-disabled:text-(--text)',
        itemLeadingIcon: 'text-(--icon)',
        itemDescription: menu.itemDescription,
      },
      variants: {
        size: {
          md: {
            item: 'min-h-7 px-2 py-1 gap-2 text-[12.5px]',
            itemLeadingIcon: 'size-3.5',
            label: 'px-2 py-1 text-[12.5px] font-normal text-(--text-2)',
          },
        },
      },
      compoundVariants: [
        {
          color: 'error',
          active: false,
          class: {
            item: 'text-(--danger) data-highlighted:not-data-disabled:text-(--danger)',
            itemLeadingIcon: 'text-(--danger) group-data-highlighted:text-(--danger)',
          },
        },
      ],
    },
    tooltip: {
      slots: {
        content:
          'h-auto px-2 py-1 rounded-md bg-(--primary) text-(--on-primary) text-[11.5px] ring-0 shadow-none gap-1.5',
      },
    },
    kbd: {
      base: 'rounded-sm font-medium font-sans normal-case',
      variants: { size: { md: 'h-[18px] min-w-[18px] px-1 text-[10.5px]' } },
      compoundVariants: [
        { color: 'neutral', variant: 'outline', class: 'ring-(--border-input) text-(--text-3)' },
      ],
      defaultVariants: { color: 'neutral', variant: 'outline', size: 'md' },
    },
    badge: {
      variants: {
        size: {
          sm: {
            base: 'h-[18px] px-1.5 py-0 text-[11px] rounded-sm gap-1',
            leadingIcon: 'size-[11px]',
          },
        },
      },
      compoundVariants: [
        { color: 'neutral', variant: 'soft', class: 'bg-(--btn2) text-(--text-2)' },
        { color: 'warning', variant: 'soft', class: 'bg-(--warn-bg) text-(--warn)' },
        { color: 'neutral', variant: 'outline', class: 'ring-(--border-input) text-(--text-3)' },
      ],
      defaultVariants: { color: 'neutral', variant: 'soft', size: 'sm' },
    },
    switch: {
      slots: {
        base: 'data-[state=unchecked]:bg-(--switch-off) data-[state=checked]:bg-(--primary) transition-[background-color]',
        thumb:
          'shadow-none data-[state=checked]:bg-(--on-primary) data-[state=unchecked]:bg-(--knob-off) transition-[transform,translate,background-color] duration-200 ease-[cubic-bezier(.2,.7,.2,1)]',
        label: 'font-normal text-[12.5px] text-(--text-2)',
      },
      defaultVariants: { size: 'xs' },
    },
    // The design's dialog: 420px, no dividers, a 15px title, actions at the bottom right.
    modal: {
      slots: {
        content: 'divide-y-0 gap-4 px-5 pt-4.5 pb-4',
        header: 'min-h-0 items-start p-0 sm:px-0 pe-8',
        body: 'p-0 sm:p-0',
        footer: 'justify-end gap-2 p-0 sm:px-0',
        title: 'text-[15px] leading-[22px] font-semibold text-(--strong)',
        description: 'mt-0.5 text-[12.5px] leading-[18px] text-(--text-3)',
        close: 'top-4 end-4',
      },
      variants: {
        overlay: { true: { overlay: 'bg-black/32' } },
        fullscreen: {
          false: {
            content:
              'w-[calc(100vw-2rem)] max-w-105 rounded-[10px] bg-(--panel) ring-0 shadow-(--shadow)',
          },
        },
      },
    },
    // Search reads like the app's menus: 13px input, 12.5px rows, 11px group labels.
    dashboardSearch: {
      slots: { modal: 'gap-0 p-0' },
      variants: { fullscreen: { false: { modal: 'sm:max-w-140 sm:h-[26rem]' } } },
    },
    commandPalette: {
      slots: {
        root: 'divide-(--border)',
        label: 'font-medium text-(--text-3)',
        item: 'items-center before:rounded-md data-highlighted:not-data-disabled:before:bg-(--hover)',
        itemLeadingIcon: 'text-(--icon)',
        itemLabelBase: 'text-(--text)',
        itemLabelSuffix: 'text-(--text-3)',
        itemDescription: 'text-(--text-3)',
        empty: 'text-(--text-3)',
      },
      variants: {
        size: {
          md: {
            input: '[&>input]:h-11 [&>input]:text-[13px]',
            empty: 'py-6 text-[12.5px]',
            label: 'flex h-6 items-center px-2 py-0 text-[11px]',
            item: 'h-7 px-2 py-0 gap-2 text-[12.5px]',
            itemLeadingIcon: 'size-3.75',
            itemTrailingIcon: 'size-3.75',
            itemTrailingHighlightedIcon: 'size-3.75',
          },
        },
      },
    },
    toast: {
      slots: {
        root: 'bg-(--raised) ring-0 shadow-(--shadow) rounded-lg p-3',
        title: 'text-[12.5px]',
        description: 'text-[12px] text-(--text-2) select-text',
      },
    },
    dashboardPanel: {
      slots: { root: 'min-h-0 lg:not-last:border-(--border)', body: 'gap-6 p-6 sm:p-6' },
    },
    dashboardNavbar: {
      slots: {
        root: 'h-11 border-(--border) px-0 sm:px-0 ps-3.5 pe-2.5 sm:ps-3.5 sm:pe-2.5',
        title: 'text-[13px] font-semibold text-(--strong)',
      },
    },
    formField: {
      slots: {
        label: 'text-[12px] font-medium text-(--text-2)',
        hint: 'text-[11.5px] text-(--text-3)',
        help: 'mt-1.5 text-[12px] text-(--text-3)',
        description: 'text-[12px] text-(--text-3)',
        container: 'mt-1.5',
      },
    },
    // Replies read like the rest of the app: 13/20 text, 12px between blocks, small headings.
    prose: {
      p: { base: 'my-3 leading-5' },
      ul: { base: 'my-3 ps-5 marker:text-(--text-3)' },
      ol: { base: 'my-3 ps-5 marker:text-(--text-3)' },
      li: { base: 'my-1 ps-0 leading-5' },
      code: {
        base: 'inline rounded-sm px-[5px] py-px font-mono text-[12.5px] font-normal',
        variants: { color: { neutral: 'border-0 bg-(--btn2) text-(--text)' } },
      },
      pre: {
        slots: {
          root: 'my-3',
          base: 'rounded-lg border border-(--border) bg-(--code-bg) px-3 py-1.5 font-mono text-[12.5px]/5 text-(--code)',
        },
      },
      a: {
        base: 'font-normal text-(--text) underline decoration-(--border-strong) underline-offset-2 hover:decoration-(--text) border-0',
      },
      h1: { slots: { base: 'mt-5 mb-3 text-[15px] leading-6 font-semibold text-(--strong)' } },
      h2: {
        slots: {
          base: 'mt-5 mb-3 text-[14px] leading-5 font-semibold text-(--strong) [&_code]:text-[12.5px]',
        },
      },
      h3: {
        slots: {
          base: 'mt-4 mb-2 text-[13px] leading-5 font-semibold text-(--strong) [&_code]:text-[12.5px]',
        },
      },
      h4: { slots: { base: 'mt-4 mb-2 text-[13px] leading-5 font-medium text-(--strong)' } },
      blockquote: { base: 'border-s-2 border-(--border-strong) ps-3 text-(--text-2) not-italic' },
      hr: { base: 'my-4 border-(--border)' },
      table: { slots: { root: 'my-3' } },
      th: { base: 'px-2.5 py-1.5 text-[12.5px] font-medium border-(--border)' },
      td: { base: 'px-2.5 py-1.5 text-[12.5px] border-(--border)' },
    },
  },
});
