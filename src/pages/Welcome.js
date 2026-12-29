import './css/welcome.css';

import React, {Component} from 'react';
import {Helmet} from 'react-helmet-async';
import {
  MdSearch,
  MdCheckBoxOutlineBlank,
  MdCheckBox,
  MdExpandMore,
  MdExpandLess,
  MdFilterList,
  MdClose,
  MdStar,
  MdStarBorder,
} from 'react-icons/md';
import _ from 'lodash';

import clsx from 'clsx';
import Nav from '../components/common/Nav';
import Upload from '../components/Upload';
import PuzzleList from '../components/PuzzleList';
import SavedSearches from '../components/PuzzleList/SavedSearches';
import {WelcomeVariantsControl} from '../components/WelcomeVariantsControl';
import {isMobile, colorAverage} from '../lib/jsUtils';

const BLUE = '#6aa9f4';
const WHITE = '#FFFFFF';

const handleLabelMouseDown = (e) => {
  e.preventDefault();
};

export default class Welcome extends Component {
  constructor(props) {
    super(props);
    this.state = {
      collapsedFilters: {},
      mobileSidebarOpen: false,
      uploadedPuzzles: 0,
    };
    this.loading = false;
    this.mobile = isMobile();
    this.searchInput = React.createRef();
    this.nav = React.createRef();
    // Initialize to 0 so the navStyle/navTextStyle/navLinkStyle getters
    // produce real CSS values (0 px translateY, 0 px top, etc.) instead
    // of NaN if the ref hasn't attached yet. Both work in practice (CSS
    // ignores NaN), but 0 is cleaner and avoids React warnings about
    // NaN values in inline style props.
    this.navHeight = 0;
  }

  componentDidMount() {
    // Nav returns null when `hidden` is set, and ref attachment can also
    // race with componentDidMount in dev/strict-mode double-render. Guard
    // the deref so we don't throw a null-pointer error on the homepage.
    if (this.nav.current) {
      this.navHeight = this.nav.current.getBoundingClientRect().height;
      // First render uses navHeight=0 from the constructor, which collapses
      // .welcome--nav to height: 0 on mobile and lets the search bar overlap
      // the nav. Force a re-render now that we have the real measurement.
      this.forceUpdate();
    }
  }

  get showingSidebar() {
    // eventually, allow mobile to toggle sidebar
    return !this.mobile;
  }

  get navStyle() {
    if (!this.mobile) return undefined;
    const motion = this.motion;
    const {searchFocused} = this.state;
    const offset = motion;
    const top = -this.navHeight * offset;
    const height = this.navHeight * (1 - offset);
    return {
      position: 'relative',
      top,
      height,
      opacity: searchFocused && motion === 1 ? 0 : 1,
    };
  }

  get navTextStyle() {
    if (!this.mobile) return undefined;
    const motion = this.motion;
    const opacity = _.clamp(1 - 3 * motion, 0, 1);
    const translateY = this.navHeight * motion;
    return {
      opacity,
      transform: `translateY(${translateY}px)`,
    };
  }

  get navLinkStyle() {
    if (!this.mobile) return undefined;
    const motion = this.motion;
    const translateY = this.navHeight * motion;
    return {
      transform: `translateY(${translateY}px)`,
      zIndex: 2,
    };
  }

  handleScroll = (top) => {
    if (!this.mobile) return;
    const motion = _.clamp(top / 100, 0, 1);
    this.setState({
      motion,
    });
  };

  renderPuzzles() {
    return (
      <PuzzleList
        fencing={this.props.fencing}
        uploadedPuzzles={this.state.uploadedPuzzles}
        userHistory={{}}
        sizeFilter={this.props.sizeFilter}
        statusFilter={this.props.statusFilter}
        typeFilter={this.props.typeFilter}
        dayOfWeekFilter={this.props.dayOfWeekFilter}
        minRating={this.props.minRating}
        sortBy={this.props.sortBy}
        search={this.props.search}
        onScroll={this.handleScroll}
      />
    );
  }

  handleCreatePuzzle = () => {
    this.setState((prev) => ({uploadedPuzzles: prev.uploadedPuzzles + 1}));
  };

  handleFilterChange = (header, name, on) => {
    if (header === 'Size') {
      this.props.setSizeFilter({
        ...this.props.sizeFilter,
        [name]: on,
      });
    } else if (header === 'Status') {
      this.props.setStatusFilter({
        ...this.props.statusFilter,
        [name]: on,
      });
    } else if (header === 'Type') {
      this.props.setTypeFilter({
        ...this.props.typeFilter,
        [name]: on,
      });
    } else if (header === 'Day') {
      this.props.setDayOfWeekFilter({
        ...this.props.dayOfWeekFilter,
        [name]: on,
      });
    }
  };

  handleSelectAll = (header) => {
    if (header === 'Day') {
      this.props.setDayOfWeekFilter({
        Mon: true,
        Tue: true,
        Wed: true,
        Thu: true,
        Fri: true,
        Sat: true,
        Sun: true,
        Unknown: true,
      });
    }
  };

  handleSelectNone = (header) => {
    if (header === 'Day') {
      this.props.setDayOfWeekFilter({
        Mon: false,
        Tue: false,
        Wed: false,
        Thu: false,
        Fri: false,
        Sat: false,
        Sun: false,
        Unknown: false,
      });
    }
  };

  updateSearch = _.debounce((search) => {
    this.props.setSearch(search);
  }, 250);

  handleSearchInput = (e) => {
    const search = e.target.value;
    this.updateSearch(search);
  };

  handleSearchFocus = () => {
    this.setState({searchFocused: true});
  };

  handleSearchBlur = () => {
    this.setState({searchFocused: false});
  };

  toggleFilterGroup = (header) => {
    this.setState((prev) => ({
      collapsedFilters: {
        ...prev.collapsedFilters,
        [header]: !prev.collapsedFilters[header],
      },
    }));
  };

  toggleMobileSidebar = () => {
    this.setState((prev) => ({mobileSidebarOpen: !prev.mobileSidebarOpen}));
  };

  closeMobileSidebar = () => {
    this.setState({mobileSidebarOpen: false});
  };

  handleCloseSidebarKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      this.closeMobileSidebar();
    }
  };

  handleSortChange = (e) => {
    this.props.setSortBy(e.target.value);
  };

  handleMinRatingClick = (e) => {
    const value = Number(e.currentTarget.dataset.value);
    // Click the active star to clear; otherwise set to that level.
    if (this.props.minRating === value) {
      this.props.setMinRating(0);
    } else {
      this.props.setMinRating(value);
    }
  };

  handleMinRatingKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      this.handleMinRatingClick(e);
    }
  };

  handleCheckboxChange = (e) => {
    const {header, name} = e.target.dataset;
    this.handleFilterChange(header, name, e.target.checked);
  };

  handleToggleFilterGroupClick = (e) => {
    const {header} = e.currentTarget.dataset;
    this.toggleFilterGroup(header);
  };

  handleToggleFilterGroupKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const {header} = e.currentTarget.dataset;
      this.toggleFilterGroup(header);
    }
  };

  handleSelectAllClick = (e) => {
    const {header} = e.currentTarget.dataset;
    this.handleSelectAll(header);
  };

  handleSelectAllKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const {header} = e.currentTarget.dataset;
      this.handleSelectAll(header);
    }
  };

  handleSelectNoneClick = (e) => {
    const {header} = e.currentTarget.dataset;
    this.handleSelectNone(header);
  };

  handleSelectNoneKeyDown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const {header} = e.currentTarget.dataset;
      this.handleSelectNone(header);
    }
  };

  renderFilters() {
    const sizeFilter = this.props.sizeFilter;
    const statusFilter = this.props.statusFilter;
    const typeFilter = this.props.typeFilter;
    const dayOfWeekFilter = this.props.dayOfWeekFilter;
    const {collapsedFilters} = this.state;

    const headerStyle = {
      fontWeight: 600,
      cursor: 'pointer',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      userSelect: 'none',
    };
    const groupStyle = {
      padding: '8px 20px',
    };
    const inputStyle = {
      margin: 'unset',
    };

    const checkboxGroup = (header, items, showQuickToggle = false) => {
      const collapsed = collapsedFilters[header];
      return (
        <div className="flex--column checkbox-group" style={groupStyle}>
          <span
            role="button"
            tabIndex={0}
            style={headerStyle}
            data-header={header}
            onClick={this.handleToggleFilterGroupClick}
            onKeyDown={this.handleToggleFilterGroupKeyDown}
          >
            {header}
            {collapsed ? (
              <MdExpandMore style={{width: 20, height: 20}} />
            ) : (
              <MdExpandLess style={{width: 20, height: 20}} />
            )}
          </span>
          {!collapsed && showQuickToggle && (
            <div className="filter-quick-toggle">
              <span
                role="button"
                tabIndex={0}
                className="filter-quick-toggle--link"
                data-header={header}
                onClick={this.handleSelectAllClick}
                onKeyDown={this.handleSelectAllKeyDown}
              >
                All
              </span>
              <span className="filter-quick-toggle--separator">/</span>
              <span
                role="button"
                tabIndex={0}
                className="filter-quick-toggle--link"
                data-header={header}
                onClick={this.handleSelectNoneClick}
                onKeyDown={this.handleSelectNoneKeyDown}
              >
                None
              </span>
            </div>
          )}
          {!collapsed &&
            _.keys(items).map((name, i) => (
              // eslint-disable-next-line react/no-array-index-key
              <label key={i} role="presentation" onMouseDown={handleLabelMouseDown}>
                <input
                  type="checkbox"
                  style={inputStyle}
                  checked={items[name]}
                  data-header={header}
                  data-name={name}
                  onChange={this.handleCheckboxChange}
                />
                {items[name] ? (
                  <MdCheckBox className="checkbox-icon" />
                ) : (
                  <MdCheckBoxOutlineBlank className="checkbox-icon" />
                )}
                <span>{name}</span>
              </label>
            ))}
        </div>
      );
    };

    const minRating = this.props.minRating || 0;
    const sortBy = this.props.sortBy || 'default';

    const sortGroup = (
      <div className="flex--column checkbox-group" style={groupStyle}>
        <span style={{...headerStyle, cursor: 'default'}}>Sort</span>
        <select
          className="welcome--sort-select"
          value={sortBy}
          onChange={this.handleSortChange}
          aria-label="Sort puzzles"
        >
          <option value="default">Newest</option>
          <option value="rating_desc">Highest rated</option>
          <option value="rating_asc">Lowest rated</option>
          <option value="time_desc">Longest solve time</option>
          <option value="time_asc">Shortest solve time</option>
          <option value="solves_desc">Most solved</option>
          <option value="solves_asc">Least solved</option>
        </select>
      </div>
    );

    const ratingGroup = (
      <div className="flex--column checkbox-group" style={groupStyle}>
        <span style={{...headerStyle, cursor: 'default'}}>Min rating</span>
        <div className="welcome--min-rating">
          {[1, 2, 3, 4, 5].map((n) => {
            const filled = n <= minRating;
            const Icon = filled ? MdStar : MdStarBorder;
            return (
              <span
                key={n}
                role="button"
                tabIndex={0}
                aria-label={`At least ${n} ${n === 1 ? 'star' : 'stars'}`}
                aria-pressed={filled}
                data-value={n}
                onClick={this.handleMinRatingClick}
                onKeyDown={this.handleMinRatingKeyDown}
                className="welcome--min-rating-star"
              >
                <Icon />
              </span>
            );
          })}
          <span className="welcome--min-rating-label">{minRating === 0 ? 'Any' : `${minRating}+`}</span>
        </div>
      </div>
    );

    return (
      <div className="flex--column flex--shrink-0 filters">
        {sortGroup}
        {ratingGroup}
        {checkboxGroup('Size', sizeFilter)}
        {checkboxGroup('Type', typeFilter)}
        {checkboxGroup('Day', dayOfWeekFilter, true)}
        {checkboxGroup('Status', statusFilter)}
      </div>
    );
  }

  get motion() {
    const {motion, searchFocused} = this.state;
    if (this.state.motion === undefined) return 0;

    return searchFocused ? Math.round(motion) : motion;
  }

  get colorMotion() {
    if (!this.mobile) return 0;
    // if (this.state.searchFocused) return 0;
    const motion = this.motion;
    const result = _.clamp(motion * 3, 0, 1);
    return result;
  }

  get searchStyle() {
    if (!this.mobile) return {flexGrow: 1};
    const motion = this.motion;
    const color = colorAverage(BLUE, WHITE, this.colorMotion);
    const {searchFocused} = this.state;
    const width = searchFocused ? 1 : _.clamp(1 - motion, 0.1, 1);
    const zIndex = searchFocused ? 3 : 0;
    return {
      color,
      width: `${width * 100}%`,
      zIndex,
    };
  }

  get searchInputStyle() {
    if (!this.mobile) return undefined;
    const color = colorAverage(BLUE, WHITE, this.colorMotion);
    const backgroundColor = colorAverage(WHITE, BLUE, this.colorMotion);
    const paddingTop = (1 - this.motion) * 10;
    const paddingBottom = paddingTop;
    return {
      color,
      backgroundColor,
      paddingTop,
      paddingBottom,
    };
  }

  get searchIconGraphicsStyle() {
    if (!this.mobile) return undefined;
    const stroke = colorAverage(BLUE, WHITE, this.colorMotion);
    return {
      stroke,
    };
  }

  handleSearchIconTouchEnd = (e) => {
    this.searchInput.current && this.searchInput.current.focus();
    e.preventDefault();
    e.stopPropagation();
  };

  get currentFilter() {
    const {search, sortBy, minRating, statusFilter, sizeFilter, typeFilter, dayOfWeekFilter} = this.props;
    return {
      search: search || '',
      sortBy: sortBy || 'default',
      minRating: minRating || 0,
      statusFilter,
      sizeFilter,
      typeFilter,
      dayOfWeekFilter,
    };
  }

  applySavedSearch = (filter) => {
    // A search still waiting out its debounce would land after this and undo it.
    this.updateSearch.cancel();
    if (this.searchInput.current) this.searchInput.current.value = filter.search;
    this.props.setSearch(filter.search);
    this.props.setSortBy(filter.sortBy);
    this.props.setMinRating(filter.minRating);
    this.props.setStatusFilter(filter.statusFilter);
    this.props.setSizeFilter(filter.sizeFilter);
    this.props.setTypeFilter(filter.typeFilter);
    this.props.setDayOfWeekFilter(filter.dayOfWeekFilter);
  };

  renderSearch() {
    const grow = this.mobile ? 0 : 1;
    return (
      <div
        className="flex flex--shrink-0 welcome--searchbar--container"
        style={{justifyContent: this.mobile ? 'flex-end' : 'flex-start'}}
      >
        <div
          className="flex flex--align-center welcome--searchbar--wrapper"
          style={{...this.searchStyle, flexGrow: grow}}
        >
          <MdSearch className="welcome--searchicon" onTouchEnd={this.handleSearchIconTouchEnd} />
          <input
            ref={this.searchInput}
            style={this.searchInputStyle}
            placeholder=" "
            onFocus={this.handleSearchFocus}
            onBlur={this.handleSearchBlur}
            onInput={this.handleSearchInput}
            defaultValue={this.props.search}
            className="welcome--searchbar"
          />
        </div>
        {this.mobile && (
          <button
            className="mobile-filter-button"
            onClick={this.toggleMobileSidebar}
            aria-label="Open filters"
          >
            <MdFilterList />
          </button>
        )}
      </div>
    );
  }

  renderQuickUpload() {
    return (
      <div className="flex quickplay" style={{width: 200}}>
        <Upload v2 fencing={this.props.fencing} onCreate={this.handleCreatePuzzle} />
      </div>
    );
  }

  renderMobileSidebar() {
    const {mobileSidebarOpen} = this.state;
    return (
      <>
        <div
          role="button"
          tabIndex={0}
          className={clsx('mobile-sidebar-overlay', {open: mobileSidebarOpen})}
          onClick={this.closeMobileSidebar}
          onKeyDown={this.handleCloseSidebarKeyDown}
        />
        <div className={clsx('flex--column mobile-sidebar', {open: mobileSidebarOpen})}>
          <div className="flex flex--align-center mobile-sidebar--header">
            <span>Filters</span>
            <MdClose className="mobile-sidebar--close" onClick={this.closeMobileSidebar} />
          </div>
          <div className="flex--column flex--grow" style={{overflowY: 'auto'}}>
            {this.renderFilters()}
            <WelcomeVariantsControl fencing={this.props.fencing} />
          </div>
          <div className="flex quickplay" style={{width: '100%'}}>
            <Upload v2 fencing={this.props.fencing} onCreate={this.handleCreatePuzzle} />
          </div>
        </div>
      </>
    );
  }

  render() {
    return (
      <div className={clsx('flex--column flex--grow welcome', {mobile: this.mobile})}>
        <Helmet>
          <title>Cross with Friends</title>
        </Helmet>
        <div className="welcome--nav" style={this.navStyle}>
          <Nav
            v2
            mobile={this.mobile}
            textStyle={this.navTextStyle}
            linkStyle={this.navLinkStyle}
            divRef={this.nav}
          />
        </div>
        <div className="flex flex--grow" style={{flexBasis: 1}}>
          {this.showingSidebar && (
            <div className="flex--column flex--shrink-0 welcome--sidebar">
              {this.renderFilters()}
              <WelcomeVariantsControl fencing={this.props.fencing} />
              {!this.mobile && this.renderQuickUpload()}
            </div>
          )}
          <div className="flex--column flex--grow welcome--main">
            {this.renderSearch()}
            <SavedSearches currentFilter={this.currentFilter} onApply={this.applySavedSearch} />
            {this.renderPuzzles()}
          </div>
        </div>
        {this.mobile && this.renderMobileSidebar()}
      </div>
    );
  }
}
